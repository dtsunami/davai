/**
 * Chat Completions adapter. Grok's API is this shape, so this is its only path; for
 * OpenAI it is the fallback behind DAVAI_OPENAI_API=chat, because Chat Completions
 * cannot return reasoning summaries — openai-responses.js exists for that.
 *
 * `delta.reasoning_content` is not an OpenAI field. It is xAI's and DeepSeek's, present
 * on smaller reasoning models like grok-3-mini and absent on grok-4, so the branch below
 * is a cheap accommodation rather than a supported path.
 *
 * `delta.content` is a string on OpenAI and xAI, but Mistral's newer models stream it
 * as an array of chunks: `{type:'text', text}` and, at higher effort,
 * `{type:'thinking', thinking:[{type:'text', text}]}`. contentDeltas() flattens both.
 *
 * davai sends no `tools`, yet some models (Mistral, at least) emit native function
 * calls anyway and finish with `finish_reason: "tool_calls"`. Mistral's carry a valid
 * da_ops envelope, so they are reassembled and surfaced as a `tool_calls` event; the
 * loop runs any that hold a batch (agent/native.js) and logs every one.
 */
import OpenAI from 'openai';
import {
  capEffortByThinkBudget,
  OPENAI_EFFORT,
  OPENROUTER_EFFORT,
  videoUnsupported,
  wrapError,
} from './base.js';
import { iterateWithIdleTimeout, raceWithAbort } from './watchdog.js';

/**
 * Streaming `<think>...</think>` splitter for OpenRouter routes, xAI/Grok, DeepSeek,
 * Qwen3, vLLM, Ollama, and custom OpenAI-compatible endpoints that emit leading `<think>`
 * tags inside `delta.content` rather than `delta.reasoning_content`.
 *
 * Only inspects index 0 (after optional leading whitespace) of a turn and bypasses
 * immediately on byte 1 for normal text (or whenever native reasoning chunks arrive),
 * so `<think>` mentioned inside prose or code blocks is never touched.
 */
export class ThinkTagSplitter {
  constructor() {
    /** @type {'init'|'think'|'text'} */
    this.mode = 'init';
    this.buf = '';
  }

  markNativeThinking() {
    this.mode = 'text';
  }

  /** @returns {Array<{t: 'thinking'|'text', delta: string}>} */
  feed(chunk) {
    if (!chunk) return [];
    if (this.mode === 'text') return [{ t: 'text', delta: chunk }];

    const out = [];
    this.buf += chunk;

    if (this.mode === 'init') {
      const trimmed = this.buf.replace(/^[ \t\r\n]+/, '');
      if (!trimmed) {
        if (this.buf.length >= 32) {
          const txt = this.buf;
          this.buf = '';
          this.mode = 'text';
          return [{ t: 'text', delta: txt }];
        }
        return out;
      }
      if (trimmed.startsWith('<think>')) {
        this.mode = 'think';
        this.buf = trimmed.slice(7).replace(/^\r?\n/, '');
      } else if ('<think>'.startsWith(trimmed)) {
        return out;
      } else {
        const txt = this.buf;
        this.buf = '';
        this.mode = 'text';
        return [{ t: 'text', delta: txt }];
      }
    }

    // mode === 'think'
    if (!this.buf) return out;
    const closeIdx = this.buf.indexOf('</think>');
    if (closeIdx !== -1) {
      const thought = this.buf.slice(0, closeIdx);
      const rest = this.buf.slice(closeIdx + 8).replace(/^\r?\n/, '');
      this.buf = '';
      this.mode = 'text';
      if (thought) out.push({ t: 'thinking', delta: thought });
      if (rest) out.push({ t: 'text', delta: rest });
      return out;
    }

    let hold = 0;
    for (let k = Math.min(7, this.buf.length); k >= 1; k--) {
      if (this.buf.endsWith('</think>'.slice(0, k))) {
        hold = k;
        break;
      }
    }
    const safeLen = this.buf.length - hold;
    if (safeLen > 0) {
      out.push({ t: 'thinking', delta: this.buf.slice(0, safeLen) });
      this.buf = this.buf.slice(safeLen);
    }
    return out;
  }

  /** @returns {Array<{t: 'thinking'|'text', delta: string}>} */
  flush() {
    if (!this.buf) return [];
    const rem = this.buf;
    const kind = this.mode === 'think' ? 'thinking' : 'text';
    this.buf = '';
    this.mode = 'text';
    return [{ t: kind, delta: rem }];
  }
}

export function createOpenAI({
  apiKey,
  model,
  maxTokens,
  effort,
  hasEffortOverride = false,
  thinkingVisible = undefined,
  temperature,
  baseURL = undefined,
  defaultHeaders = undefined,
  streamTimeout = undefined,
  liveCfg = undefined,
  name = 'openai',
  client = new OpenAI({
    apiKey,
    baseURL,
    defaultHeaders,
    maxRetries: 3,
    timeout: 10 * 60 * 1000,
  }),
}) {
  /** Remember if this specific model rejected all reasoning parameters so we don't 400 every turn. */
  let reasoningUnsupported = false;

  return {
    name,
    model,

    async *send({ system, messages, signal }) {
      const effMaxTokens = liveCfg?.maxTokens ?? maxTokens;
      const effThinkingVisible = liveCfg?.thinkingVisible ?? thinkingVisible;
      const rawEffort = hasEffortOverride ? effort : (liveCfg?.effort ?? effort);
      const skipThink = liveCfg?.thinkBudget === 0 || liveCfg?._skipThinkingOnce === true;
      const baseEffort = skipThink ? 'low' : capEffortByThinkBudget(rawEffort, liveCfg?.thinkBudget);
      const params = {
        model,
        max_completion_tokens: effMaxTokens,
        messages: [
          { role: 'system', content: system },
          ...messages.map(toOpenAIMessage),
        ],
        stream: true,
        stream_options: { include_usage: true },
      };
      if (temperature != null) params.temperature = temperature;
      if (baseEffort && !reasoningUnsupported) {
        if (name === 'openrouter') {
          params.reasoning = {
            effort: skipThink ? 'low' : OPENROUTER_EFFORT[baseEffort] || 'medium',
            ...(effThinkingVisible === false ? { exclude: true } : {}),
          };
        } else {
          params.reasoning_effort = skipThink ? 'none' : OPENAI_EFFORT[baseEffort] || 'medium';
        }
      }

      let stream;
      try {
        stream = await raceWithAbort(client.chat.completions.create(params, { signal }), signal);
      } catch (err) {
        // Whichever hint this adapter sent, not a fixed one: OpenRouter carries
        // `reasoning`, everyone else `reasoning_effort`.
        const hint = params.reasoning ? 'reasoning' : params.reasoning_effort ? 'reasoning_effort' : null;
        if (err?.status === 400 && !signal?.aborted && hint) {
          // Models like o3, gpt-5-mini, and grok-3-mini reject `reasoning_effort: 'none'`
          // with 400 while accepting `'low'`. Try `'low'` before stripping `reasoning_effort`
          // altogether (which would accidentally restore full default thinking on Act Now!).
          if (hint === 'reasoning_effort' && params.reasoning_effort === 'none') {
            params.reasoning_effort = 'low';
            try {
              stream = await raceWithAbort(
                client.chat.completions.create(params, { signal }),
                signal,
              );
            } catch (lowErr) {
              if (lowErr?.status === 400 && !signal?.aborted) {
                delete params.reasoning_effort;
                reasoningUnsupported = true;
                try {
                  stream = await raceWithAbort(
                    client.chat.completions.create(params, { signal }),
                    signal,
                  );
                } catch (finalErr) {
                  throw attachStrippedDetail(finalErr, err, hint, name, signal);
                }
              } else {
                throw wrapError(lowErr, name, { signal });
              }
            }
          } else {
            delete params[hint];
            reasoningUnsupported = true;
            try {
              stream = await raceWithAbort(
                client.chat.completions.create(params, { signal }),
                signal,
              );
            } catch (retryErr) {
              throw attachStrippedDetail(retryErr, err, hint, name, signal);
            }
          }
        } else {
          throw wrapError(err, name, { signal });
        }
      }

      let usage = null;
      let finish = null;
      /** @type {Map<number, {id?: string, name: string, args: string}>} */
      const toolCalls = new Map();
      const splitter = new ThinkTagSplitter();
      const watchdogOpts = {
        signal,
        ...(streamTimeout != null ? { firstChunkMs: streamTimeout, idleMs: streamTimeout } : {}),
      };
      try {
        for await (const chunk of iterateWithIdleTimeout(stream, watchdogOpts)) {
          if (chunk.usage) usage = chunk.usage;
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          const d = choice.delta;
          // OpenRouter normalizes reasoning deltas onto `delta.reasoning`, while xAI/DeepSeek
          // use `delta.reasoning_content`. Handle both without duplicating if a backend sets both.
          const reasoningDelta = d?.reasoning_content || (typeof d?.reasoning === 'string' ? d.reasoning : '');
          if (reasoningDelta) {
            splitter.markNativeThinking();
            if (effThinkingVisible !== false) yield { t: 'thinking', delta: reasoningDelta };
          }
          if (d?.content) {
            for (const ev of contentDeltas(d.content)) {
              if (ev.t === 'thinking') {
                splitter.markNativeThinking();
                if (effThinkingVisible !== false) yield ev;
              } else {
                for (const splitEv of splitter.feed(ev.delta)) {
                  if (splitEv.t === 'thinking') {
                    if (effThinkingVisible !== false) yield splitEv;
                  } else {
                    yield splitEv;
                  }
                }
              }
            }
          }
          if (d?.tool_calls) mergeToolCallDeltas(toolCalls, d.tool_calls);
          if (choice.finish_reason) finish = choice.finish_reason;
        }
        for (const tailEv of splitter.flush()) {
          if (tailEv.t === 'thinking') {
            if (effThinkingVisible !== false) yield tailEv;
          } else {
            yield tailEv;
          }
        }
      } catch (err) {
        throw wrapError(err, name, { signal });
      }

      if (toolCalls.size) yield { t: 'tool_calls', calls: [...toolCalls.values()] };

      if (usage) {
        const cached = usage.prompt_tokens_details?.cached_tokens || 0;
        const prompt = usage.prompt_tokens || 0;
        yield {
          t: 'usage',
          // prompt_tokens already includes the cached prefix. Reporting it whole as `in`
          // billed those tokens at full price *and* at the cache rate. See billedInput().
          in: Math.max(0, prompt - cached),
          out: usage.completion_tokens || 0,
          cacheRead: cached,
          cacheWrite: 0,
          contextIn: prompt,
        };
      }
      // A stream that closes without a finish_reason was cut off (dropped connection,
      // proxy timeout), not finished. Calling it end_turn hid a 4-minute Mistral stall.
      yield {
        t: 'stop',
        reason:
          finish == null
            ? 'error'
            : finish === 'length'
              ? 'max_tokens'
              : finish === 'stop'
                ? 'end_turn'
                : finish,
      };
    },

    async countTokens() {
      return null; // no pre-flight endpoint; the heuristic covers it
    },
  };
}

function attachStrippedDetail(retryErr, firstErr, hint, name, signal) {
  // Both errors matter and neither subsumes the other: the first names the
  // field that was just stripped, the second is whatever is wrong *besides*
  // that. Reporting only the second is how a reasoning-hint rejection and a
  // genuine bad-request became the same opaque line.
  const e = wrapError(retryErr, name, { signal });
  const first = wrapError(firstErr, name, { signal });
  if (first.message !== e.message) {
    e.detail = [
      `before stripping ${hint}: ${first.detail || first.message}`,
      `after: ${e.detail || e.message}`,
    ].join('\n---\n');
  }
  return e;
}

/**
 * Normalise a Chat Completions `delta.content` into harness events. Accepts a plain
 * string or an array of typed chunks; unknown chunk types are dropped, never stringified.
 * @param {unknown} content
 */
export function* contentDeltas(content) {
  if (typeof content === 'string') {
    if (content) yield { t: 'text', delta: content };
    return;
  }
  if (!Array.isArray(content)) return;
  for (const c of content) {
    if (typeof c === 'string') {
      if (c) yield { t: 'text', delta: c };
    } else if (c?.type === 'text') {
      if (c.text) yield { t: 'text', delta: c.text };
    } else if (c?.type === 'thinking') {
      const th = c.thinking;
      const text =
        typeof th === 'string'
          ? th
          : Array.isArray(th)
            ? th.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('')
            : '';
      if (text) yield { t: 'thinking', delta: text };
    }
  }
}

/**
 * Fold streamed `delta.tool_calls` fragments into `acc`, keyed by index. The first
 * fragment for an index carries the id and name; later ones append to `arguments`.
 * A fragment without an index is treated as a complete call of its own.
 * @param {Map<number, {id?: string, name: string, args: string}>} acc
 * @param {unknown} deltas
 */
export function mergeToolCallDeltas(acc, deltas) {
  if (!Array.isArray(deltas)) return;
  for (const d of deltas) {
    if (!d || typeof d !== 'object') continue;
    const i = typeof d.index === 'number' ? d.index : acc.size;
    const call = acc.get(i) || { id: undefined, name: '', args: '' };
    if (d.id) call.id = d.id;
    const fn = d.function;
    if (fn?.name && !call.name) call.name = fn.name;
    if (typeof fn?.arguments === 'string') call.args += fn.arguments;
    else if (fn?.arguments && typeof fn.arguments === 'object') call.args += JSON.stringify(fn.arguments);
    acc.set(i, call);
  }
}

export function toOpenAIMessage(m) {
  const parts = m.content.map((p) => {
    if (p.type === 'image') {
      return { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } };
    }
    if (p.type === 'video') throw videoUnsupported('openai');
    return { type: 'text', text: p.text };
  });
  // Some reasoning backends (e.g. Nebius serving reflection/beam-* on OpenRouter)
  // require prior assistant turns to carry their reasoning back in `reasoning_content`
  // and 400 when it is omitted.
  const extra = m.role === 'assistant' && m.thinking ? { reasoning_content: m.thinking } : {};
  // A text-only message is cheaper to send as a plain string.
  if (parts.every((p) => p.type === 'text')) {
    return { role: m.role, content: parts.map((p) => p.text).join('\n'), ...extra };
  }
  return { role: m.role, content: parts, ...extra };
}
