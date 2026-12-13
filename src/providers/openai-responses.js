/**
 * OpenAI adapter on the Responses API.
 *
 * Chat Completions never exposes reasoning: the model thinks, you are billed for the
 * tokens, and you see nothing. Responses is the only OpenAI surface that streams
 * reasoning summaries, which is the whole reason this adapter exists alongside
 * openai.js — that one still serves Grok, whose API is Chat-Completions-shaped and has
 * no /v1/responses.
 *
 * Notes that matter here and nowhere else:
 *  - the system prompt is `instructions`, not a message with role "system"
 *  - `max_output_tokens`, not `max_completion_tokens`
 *  - summaries arrive only when reasoning.summary is set, and some organisations must
 *    be verified before OpenAI will return them at all — so absence is not an error
 *  - assistant history uses output_text parts, user history input_text; mixing them up
 *    is a 400 that reads like a schema complaint
 *  - store defaults to true, retaining the conversation server-side. davai resends its
 *    own history every turn and never uses previous_response_id, so it opts out.
 */
import OpenAI from 'openai';
import { capEffortByThinkBudget, OPENAI_EFFORT, videoUnsupported, wrapError } from './base.js';
import { iterateWithIdleTimeout, raceWithAbort } from './watchdog.js';

export function createOpenAIResponses({
  apiKey,
  model,
  maxTokens,
  effort,
  hasEffortOverride = false,
  temperature,
  thinkingVisible,
  baseURL = undefined,
  streamTimeout = undefined,
  liveCfg = undefined,
  name = 'openai',
  client = new OpenAI({ apiKey, baseURL, maxRetries: 3, timeout: 10 * 60 * 1000 }),
}) {
  return {
    name,
    model,
    api: 'responses',

    async *send({ system, messages, signal }) {
      const effMaxTokens = liveCfg?.maxTokens ?? maxTokens;
      const effThinkingVisible = liveCfg?.thinkingVisible ?? thinkingVisible;
      const rawEffort = hasEffortOverride ? effort : (liveCfg?.effort ?? effort);
      const skipThink = liveCfg?.thinkBudget === 0 || liveCfg?._skipThinkingOnce === true;
      const effEffort = skipThink ? 'low' : capEffortByThinkBudget(rawEffort, liveCfg?.thinkBudget);
      const params = {
        model,
        instructions: system,
        input: messages.map(toResponsesItem),
        max_output_tokens: effMaxTokens,
        stream: true,
        store: false,
      };
      if (temperature != null) params.temperature = temperature;
      if (effEffort) {
        params.reasoning = {
          effort: skipThink ? 'low' : OPENAI_EFFORT[effEffort] || 'medium',
          // Without this the model still reasons and still bills reasoning tokens; it
          // just never tells you what it was weighing.
          ...(effThinkingVisible && !skipThink ? { summary: 'auto' } : {}),
        };
      }

      let stream;
      try {
        stream = await raceWithAbort(client.responses.create(params, { signal }), signal);
      } catch (err) {
        if (err?.status === 400 && !signal?.aborted && params.reasoning) {
          const msg = `${err?.message || ''} ${err?.error?.message || ''}`;
          // Unverified OpenAI orgs reject `reasoning.summary` while still supporting
          // `reasoning.effort`: strip `summary` first so effort control survives.
          if (params.reasoning.summary && /summary|verif|organi[sz]ation/i.test(msg)) {
            params.reasoning = { effort: params.reasoning.effort };
            try {
              stream = await raceWithAbort(client.responses.create(params, { signal }), signal);
            } catch (summaryRetryErr) {
              if (summaryRetryErr?.status === 400 && !signal?.aborted) {
                delete params.reasoning;
                try {
                  stream = await raceWithAbort(
                    client.responses.create(params, { signal }),
                    signal,
                  );
                } catch (finalErr) {
                  throw wrapError(finalErr, name, { signal });
                }
              } else {
                throw wrapError(summaryRetryErr, name, { signal });
              }
            }
          } else {
            // Non-reasoning models reject the reasoning block outright.
            delete params.reasoning;
            try {
              stream = await raceWithAbort(client.responses.create(params, { signal }), signal);
            } catch (retryErr) {
              throw wrapError(retryErr, name, { signal });
            }
          }
        } else {
          throw wrapError(err, name, { signal });
        }
      }

      yield* translateStream(stream, name, {
        signal,
        streamTimeout,
        thinkingVisible: effThinkingVisible,
      });
    },

    async countTokens() {
      return null; // no pre-flight endpoint; the heuristic covers it
    },
  };
}

/**
 * Responses events -> davai events.
 *
 * Separate and exported so the mapping can be tested against recorded event shapes
 * without a network call, which is the only way to cover a translation this fiddly.
 *
 * @param {AsyncIterable<object>|Iterable<object>} stream
 * @param {string} name provider name for error messages
 */
export async function* translateStream(
  stream,
  name = 'openai',
  { signal, streamTimeout, thinkingVisible = true } = {},
) {
  let usage = null;
  let stop = null;
  let refusal = '';

  const watchdogOpts = {
    signal,
    ...(streamTimeout != null ? { firstChunkMs: streamTimeout, idleMs: streamTimeout } : {}),
  };

  try {
    for await (const event of iterateWithIdleTimeout(stream, watchdogOpts)) {
      const type = event?.type || '';

      if (type === 'response.output_text.delta') {
        if (event.delta) yield { t: 'text', delta: event.delta };
        continue;
      }

      // reasoning_summary_text is the documented name; reasoning_summary and
      // reasoning_text (full CoT on open-weight / compatible Responses endpoints) are
      // accepted too.
      if (
        type === 'response.reasoning_summary_text.delta' ||
        type === 'response.reasoning_summary.delta' ||
        type === 'response.reasoning_text.delta' ||
        type === 'response.reasoning.delta'
      ) {
        if (event.delta && thinkingVisible !== false) yield { t: 'thinking', delta: event.delta };
        continue;
      }

      // A summary can arrive in several parts; keep them from running together.
      if (
        type === 'response.reasoning_summary_part.added' &&
        event.summary_index > 0 &&
        thinkingVisible !== false
      ) {
        yield { t: 'thinking', delta: '\n\n' };
        continue;
      }

      if (type === 'response.refusal.delta') {
        refusal += event.delta || '';
        continue;
      }

      if (type === 'response.completed' || type === 'response.incomplete') {
        usage = event.response?.usage || usage;
        const reason = event.response?.incomplete_details?.reason;
        if (reason === 'max_output_tokens') stop = { reason: 'max_tokens' };
        else if (type === 'response.incomplete') stop = { reason: reason || 'incomplete' };
        else stop = { reason: 'end_turn' };
        continue;
      }

      if (type === 'response.failed') {
        const message = event.response?.error?.message || 'the response failed';
        throw wrapError({ message, status: event.response?.error?.status }, name, { signal });
      }

      if (type === 'error') {
        throw wrapError({ message: event.message || 'stream error', status: event.code }, name, {
          signal,
        });
      }
    }
  } catch (err) {
    throw wrapError(err, name, { signal });
  }

  if (usage) {
    const cached = usage.input_tokens_details?.cached_tokens || 0;
    const input = usage.input_tokens || 0;
    yield {
      t: 'usage',
      // input_tokens already includes the cached prefix; `in` is fresh-only. See billedInput().
      in: Math.max(0, input - cached),
      // Reasoning tokens are already inside output_tokens — counted, not added twice.
      out: usage.output_tokens || 0,
      cacheRead: cached,
      cacheWrite: 0,
      contextIn: input,
    };
  }

  if (refusal) {
    yield { t: 'stop', reason: 'refusal', detail: refusal };
    return;
  }
  yield { t: 'stop', reason: stop?.reason || 'end_turn' };
}

/**
 * One davai message as a Responses input item. Assistant turns carry output_text parts
 * and user turns input_text — the API rejects the pair swapped.
 */
function toResponsesItem(m) {
  const assistant = m.role === 'assistant';
  return {
    role: m.role,
    content: m.content.map((p) => {
      if (p.type === 'image') {
        return { type: 'input_image', image_url: `data:${p.mediaType};base64,${p.data}` };
      }
      if (p.type === 'video') throw videoUnsupported('openai');
      return { type: assistant ? 'output_text' : 'input_text', text: p.text };
    }),
  };
}
