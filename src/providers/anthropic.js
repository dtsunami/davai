/**
 * Anthropic adapter.
 *
 * Notes that matter here and nowhere else in this codebase:
 *  - adaptive thinking; budget_tokens is rejected with a 400 on current models
 *  - effort lives in output_config, not top-level
 *  - reasoning streams empty unless thinking.display is set
 *  - stop_reason "refusal" arrives as HTTP 200, so check before reading content
 *  - the system prefix is marked cache_control: a REPL resends history every turn,
 *    so caching it is the single largest cost lever available
 */
import Anthropic from '@anthropic-ai/sdk';
import { videoUnsupported, wrapError } from './base.js';
import { iterateWithIdleTimeout } from './watchdog.js';

export function createAnthropic({
  apiKey,
  model,
  maxTokens,
  effort,
  temperature,
  thinkingVisible,
  streamTimeout,
  liveCfg = undefined,
}) {
  const client = new Anthropic({ apiKey, maxRetries: 3, timeout: 10 * 60 * 1000 });

  return {
    name: 'anthropic',
    model,

    async *send({ system, messages, signal }) {
      const effMaxTokens = liveCfg?.maxTokens ?? maxTokens;
      const skipThink = liveCfg?.thinkBudget === 0 || liveCfg?._skipThinkingOnce === true;
      const params = {
        model,
        max_tokens: effMaxTokens,
        // Cache the stable prefix (system prompt + protocol + grounding), and the
        // conversation so far: see withCacheBreakpoints.
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: withCacheBreakpoints(messages.map(toAnthropicMessage)),
      };

      if (model.startsWith('claude-haiku')) {
        // Haiku 4.5 predates adaptive thinking and rejects output_config.effort.
        if (temperature != null) params.temperature = temperature;
      } else if (skipThink) {
        params.output_config = { effort: 'low' };
      } else {
        params.thinking = {
          type: 'adaptive',
          ...(thinkingVisible ? { display: 'summarized' } : {}),
        };
        params.output_config = { effort };
      }

      let stream;
      try {
        stream = client.messages.stream(params, { signal });
      } catch (err) {
        throw wrapError(err, 'anthropic');
      }

      const watchdogOpts = {
        signal,
        ...(streamTimeout != null ? { firstChunkMs: streamTimeout, idleMs: streamTimeout } : {}),
      };
      try {
        for await (const event of iterateWithIdleTimeout(stream, watchdogOpts)) {
          if (event.type === 'content_block_delta') {
            if (event.delta.type === 'text_delta') {
              yield { t: 'text', delta: event.delta.text };
            } else if (event.delta.type === 'thinking_delta') {
              yield { t: 'thinking', delta: event.delta.thinking };
            }
          } else if (event.type === 'message_delta' && event.usage) {
            // interim usage; the final message carries the authoritative numbers
          }
        }

        const final = await stream.finalMessage();
        const input = final.usage.input_tokens || 0;
        const cacheRead = final.usage.cache_read_input_tokens || 0;
        const cacheWrite = final.usage.cache_creation_input_tokens || 0;
        yield {
          t: 'usage',
          // Anthropic is already the canonical shape: input_tokens excludes the cache
          // fields, so `in` is fresh and the total is the sum.
          in: input,
          out: final.usage.output_tokens || 0,
          cacheRead,
          cacheWrite,
          contextIn: input + cacheRead + cacheWrite,
        };

        if (final.stop_reason === 'refusal') {
          yield {
            t: 'stop',
            reason: 'refusal',
            detail:
              final.stop_details?.explanation ||
              `declined (${final.stop_details?.category || 'unspecified'})`,
          };
        } else {
          yield { t: 'stop', reason: final.stop_reason || 'end_turn' };
        }
      } catch (err) {
        throw wrapError(err, 'anthropic');
      }
    },

    /** Exact pre-flight token count — Anthropic is the only provider that offers this. */
    async countTokens({ system, messages }) {
      try {
        const r = await client.messages.countTokens({
          model,
          system,
          messages: messages.map(toAnthropicMessage),
        });
        return r.input_tokens;
      } catch {
        return null; // fall back to the heuristic
      }
    },
  };
}

function toAnthropicMessage(m) {
  return {
    role: m.role,
    content: m.content.map((p) => {
      if (p.type === 'image') {
        return { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } };
      }
      if (p.type === 'video') throw videoUnsupported('anthropic');
      return { type: 'text', text: p.text };
    }),
  };
}

/**
 * Put cache breakpoints on the last block of the two most recent user messages.
 *
 * Marking only the system prompt cached the one part of the request that never grows;
 * the history, which is most of the tokens in a long session, was billed at full price
 * on every step. Between compactions the ledger only appends, so the previous step's
 * request is a prefix of this one and the newest breakpoint reads it back. The earlier
 * breakpoint keeps a hit when one step appends more blocks than the API's lookback
 * window. Compaction rewrites history and costs one cache write — expected.
 *
 * System + 2 stays under the limit of 4 breakpoints per request. Mutates in place: the
 * blocks are fresh objects built by toAnthropicMessage.
 */
export function withCacheBreakpoints(messages) {
  let marked = 0;
  for (let i = messages.length - 1; i >= 0 && marked < 2; i--) {
    const m = messages[i];
    if (m.role !== 'user' || !m.content.length) continue;
    m.content[m.content.length - 1].cache_control = { type: 'ephemeral' };
    marked++;
  }
  return messages;
}
