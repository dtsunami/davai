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
import { ANTHROPIC_EFFORT, capEffortByThinkBudget, videoUnsupported, wrapError } from './base.js';
import { iterateWithIdleTimeout, raceWithAbort } from './watchdog.js';

const EFFORT_BUDGET_TOKENS = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 32768,
};

function isLegacyNoThinkingClaude(modelId) {
  return /^claude-(?:2|3-5|3-haiku|3-opus|3-sonnet|instant)/i.test(String(modelId || ''));
}

function usesBudgetThinkingClaude(modelId) {
  return /^claude-(?:3-7|(?:sonnet|opus|haiku)-4-(?:0|1|5|2025))/i.test(String(modelId || ''));
}

function resolveClaudeThinkingBudget(thinkBudget, effort, maxTokens) {
  if (maxTokens < 2048) return null;
  const want =
    typeof thinkBudget === 'number' && thinkBudget > 0
      ? thinkBudget
      : EFFORT_BUDGET_TOKENS[effort] || 8192;
  return Math.min(maxTokens - 1024, Math.max(1024, want));
}

export function createAnthropic({
  apiKey,
  model,
  maxTokens,
  effort,
  hasEffortOverride = false,
  temperature,
  thinkingVisible,
  streamTimeout,
  liveCfg = undefined,
  client = new Anthropic({ apiKey, maxRetries: 3, timeout: 10 * 60 * 1000 }),
}) {
  return {
    name: 'anthropic',
    model,

    async *send({ system, messages, signal }) {
      const effMaxTokens = liveCfg?.maxTokens ?? maxTokens;
      const effThinkingVisible = liveCfg?.thinkingVisible ?? thinkingVisible;
      const rawEffort = hasEffortOverride ? effort : (liveCfg?.effort ?? effort);
      const skipThink = liveCfg?.thinkBudget === 0 || liveCfg?._skipThinkingOnce === true;
      const effEffort = skipThink ? 'low' : capEffortByThinkBudget(rawEffort, liveCfg?.thinkBudget);
      const baseParams = {
        model,
        max_tokens: effMaxTokens,
        // Cache the stable prefix (system prompt + protocol + grounding), and the
        // conversation so far: see withCacheBreakpoints.
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: withCacheBreakpoints(messages.map(toAnthropicMessage)),
      };

      const params = { ...baseParams };
      if (model.startsWith('claude-haiku') || isLegacyNoThinkingClaude(model)) {
        // Haiku 4.5 / Claude 3.5 predate adaptive thinking and reject output_config.effort.
        if (temperature != null) params.temperature = temperature;
      } else if (usesBudgetThinkingClaude(model)) {
        if (!skipThink) {
          const budget = resolveClaudeThinkingBudget(liveCfg?.thinkBudget, effEffort, effMaxTokens);
          if (budget) params.thinking = { type: 'enabled', budget_tokens: budget };
        } else if (temperature != null) {
          params.temperature = temperature;
        }
      } else if (skipThink) {
        params.output_config = { effort: 'low' };
      } else {
        params.thinking = {
          type: 'adaptive',
          ...(effThinkingVisible ? { display: 'summarized' } : {}),
        };
        if (effEffort) {
          params.output_config = { effort: ANTHROPIC_EFFORT[effEffort] || 'high' };
        }
      }

      const watchdogOpts = {
        signal,
        ...(streamTimeout != null ? { firstChunkMs: streamTimeout, idleMs: streamTimeout } : {}),
      };

      // Anthropic's messages.stream() defers the HTTP POST until iteration begins. If a
      // model rejects `output_config.effort: 'max'`, `thinking.type: 'adaptive'`, or any
      // thinking parameter with HTTP 400 before streaming a single chunk, degrade cleanly.
      let activeParams = params;
      for (let fallback = 0; ; fallback++) {
        let stream;
        let sawDelta = false;
        try {
          stream = client.messages.stream(activeParams, { signal });
          for await (const event of iterateWithIdleTimeout(stream, watchdogOpts)) {
            if (event.type === 'content_block_delta') {
              if (event.delta.type === 'text_delta') {
                sawDelta = true;
                yield { t: 'text', delta: event.delta.text };
              } else if (event.delta.type === 'thinking_delta') {
                sawDelta = true;
                if (effThinkingVisible !== false) {
                  yield { t: 'thinking', delta: event.delta.thinking };
                }
              }
            } else if (event.type === 'message_delta' && event.usage) {
              // interim usage; the final message carries the authoritative numbers
            }
          }

          const final = await raceWithAbort(stream.finalMessage(), signal);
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
          break;
        } catch (err) {
          if (!sawDelta && !signal?.aborted && err?.status === 400 && fallback < 2) {
            if (activeParams.output_config?.effort === 'max') {
              activeParams = { ...activeParams, output_config: { effort: 'high' } };
              continue;
            }
            if (activeParams.thinking?.type === 'adaptive' && !skipThink) {
              const budget = resolveClaudeThinkingBudget(liveCfg?.thinkBudget, effEffort, effMaxTokens);
              const nextParams = { ...baseParams };
              if (budget) nextParams.thinking = { type: 'enabled', budget_tokens: budget };
              activeParams = nextParams;
              continue;
            }
            if (activeParams.thinking || activeParams.output_config) {
              activeParams = {
                ...baseParams,
                ...(temperature != null ? { temperature } : {}),
              };
              continue;
            }
          }
          throw wrapError(err, 'anthropic', { signal });
        }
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
