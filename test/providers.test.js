import { describe, it, expect } from 'vitest';
import { createOpenAIResponses, translateStream } from '../src/providers/openai-responses.js';
import { OPENAI_EFFORT, unwrapError, wrapError } from '../src/providers/base.js';

/** Collect a davai event stream. */
async function collect(iter) {
  const out = [];
  for await (const ev of iter) out.push(ev);
  return out;
}

const USAGE = {
  input_tokens: 1200,
  output_tokens: 340,
  input_tokens_details: { cached_tokens: 900 },
  output_tokens_details: { reasoning_tokens: 210 },
};

const OPS_TEXT = '\n```da_ops\n{"ops": []}\n```';

/** A recorded-shape Responses stream for a reasoning model. */
const REASONING_STREAM = [
  { type: 'response.created', response: { id: 'resp_1' } },
  { type: 'response.reasoning_summary_part.added', summary_index: 0 },
  { type: 'response.reasoning_summary_text.delta', delta: 'The helper never collapses ' },
  { type: 'response.reasoning_summary_text.delta', delta: 'runs of punctuation.' },
  { type: 'response.reasoning_summary_part.added', summary_index: 1 },
  { type: 'response.reasoning_summary_text.delta', delta: 'So read the file first.' },
  { type: 'response.output_text.delta', delta: 'Reading slug.js.' },
  { type: 'response.output_text.delta', delta: OPS_TEXT },
  { type: 'response.completed', response: { usage: USAGE } },
];

describe('translateStream', () => {
  it('maps reasoning summaries to thinking and output to text', async () => {
    const events = await collect(translateStream(REASONING_STREAM));

    const thinking = events.filter((e) => e.t === 'thinking').map((e) => e.delta);
    expect(thinking.join('')).toBe(
      'The helper never collapses runs of punctuation.\n\nSo read the file first.',
    );
    const text = events.filter((e) => e.t === 'text').map((e) => e.delta);
    expect(text.join('')).toContain('Reading slug.js.');
    expect(text.join('')).toContain('da_ops');
  });

  it('separates summary parts but does not lead with a blank', async () => {
    const events = await collect(translateStream(REASONING_STREAM));
    expect(events[0].t).toBe('thinking');
    expect(events[0].delta).not.toBe('\n\n');
  });

  it('reports usage with cached reads, counting reasoning inside output', async () => {
    const events = await collect(translateStream(REASONING_STREAM));
    const usage = events.find((e) => e.t === 'usage');
    // `in` is fresh input only (1200 - 900 cached); contextIn carries the billed total.
    expect(usage).toEqual({
      t: 'usage',
      in: 300,
      out: 340,
      cacheRead: 900,
      cacheWrite: 0,
      contextIn: 1200,
    });
  });

  it('ends on end_turn', async () => {
    const events = await collect(translateStream(REASONING_STREAM));
    expect(events.at(-1)).toEqual({ t: 'stop', reason: 'end_turn' });
  });

  it('accepts the preview event name for summaries', async () => {
    const events = await collect(
      translateStream([
        { type: 'response.reasoning_summary.delta', delta: 'older name' },
        { type: 'response.completed', response: { usage: USAGE } },
      ]),
    );
    expect(events.find((e) => e.t === 'thinking').delta).toBe('older name');
  });

  it('reports truncation as max_tokens', async () => {
    const events = await collect(
      translateStream([
        { type: 'response.output_text.delta', delta: 'half a thou' },
        {
          type: 'response.incomplete',
          response: { usage: USAGE, incomplete_details: { reason: 'max_output_tokens' } },
        },
      ]),
    );
    expect(events.at(-1)).toEqual({ t: 'stop', reason: 'max_tokens' });
  });

  it('surfaces a refusal with its text', async () => {
    const events = await collect(
      translateStream([
        { type: 'response.refusal.delta', delta: 'I cannot help ' },
        { type: 'response.refusal.delta', delta: 'with that.' },
        { type: 'response.completed', response: { usage: USAGE } },
      ]),
    );
    const stop = events.at(-1);
    expect(stop.reason).toBe('refusal');
    expect(stop.detail).toBe('I cannot help with that.');
  });

  it('throws a ProviderError on a failed response', async () => {
    await expect(
      collect(
        translateStream([{ type: 'response.failed', response: { error: { message: 'boom' } } }]),
      ),
    ).rejects.toThrow(/boom/);
  });

  it('throws on a stream error event', async () => {
    await expect(
      collect(translateStream([{ type: 'error', message: 'connection reset' }])),
    ).rejects.toThrow(/connection reset/);
  });

  it('still stops cleanly when the stream carries no usage', async () => {
    const events = await collect(
      translateStream([{ type: 'response.output_text.delta', delta: 'hi' }]),
    );
    expect(events.some((e) => e.t === 'usage')).toBe(false);
    expect(events.at(-1)).toEqual({ t: 'stop', reason: 'end_turn' });
  });
});

describe('createOpenAIResponses request shape', () => {
  /** A client that records the params it was handed and replays a canned stream. */
  const spyClient = (stream = REASONING_STREAM, fail = null) => {
    const calls = [];
    return {
      calls,
      responses: {
        async create(params) {
          // A copy, because the adapter deletes `reasoning` from this object on retry.
          calls.push({ ...params });
          if (fail && calls.length === 1) throw fail;
          return stream;
        },
      },
    };
  };

  const send = async (opts, client) => {
    const p = createOpenAIResponses({ model: 'gpt-5', maxTokens: 4000, client, ...opts });
    await collect(
      p.send({
        system: 'SYSTEM',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    );
    return client.calls;
  };

  it('sends the system prompt as instructions and opts out of storage', async () => {
    const [params] = await send({ effort: 'high', thinkingVisible: true }, spyClient());
    expect(params.instructions).toBe('SYSTEM');
    expect(params.max_output_tokens).toBe(4000);
    expect(params.store).toBe(false);
    expect(params.stream).toBe(true);
    // No system message smuggled into the input.
    expect(params.input.some((i) => i.role === 'system')).toBe(false);
  });

  it('asks for summaries only when thinking is visible', async () => {
    const [on] = await send({ effort: 'high', thinkingVisible: true }, spyClient());
    expect(on.reasoning).toEqual({ effort: 'high', summary: 'auto' });

    const [off] = await send({ effort: 'high', thinkingVisible: false }, spyClient());
    expect(off.reasoning).toEqual({ effort: 'high' });
  });

  it('maps every davai effort onto a level OpenAI accepts', async () => {
    for (const [davai, expected] of Object.entries(OPENAI_EFFORT)) {
      const [params] = await send({ effort: davai }, spyClient());
      expect(params.reasoning.effort).toBe(expected);
    }
  });

  it('retries without reasoning when the model rejects it', async () => {
    const rejection = Object.assign(new Error('unsupported'), { status: 400 });
    const client = spyClient(REASONING_STREAM, rejection);
    const calls = await send({ effort: 'high' }, client);
    expect(calls).toHaveLength(2);
    expect(calls[0].reasoning).toBeDefined();
    expect(calls[1].reasoning).toBeUndefined();
  });

  it('tags user text as input_text and assistant text as output_text', async () => {
    const client = spyClient();
    const p = createOpenAIResponses({ model: 'gpt-5', maxTokens: 100, client });
    await collect(
      p.send({
        system: 'S',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'q' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'a' }] },
          { role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: 'AAAA' }] },
        ],
      }),
    );
    const { input } = client.calls[0];
    expect(input[0].content[0].type).toBe('input_text');
    expect(input[1].content[0].type).toBe('output_text');
    expect(input[2].content[0]).toEqual({
      type: 'input_image',
      image_url: 'data:image/png;base64,AAAA',
    });
  });

  /**
   * A by-reference video has no bytes, so an adapter that only checked for `data` would
   * sail past it and send a part with neither text nor image. The refusal is on the part
   * type, not on its payload.
   */
  it('refuses a by-reference video the same as an uploaded one', async () => {
    const client = spyClient();
    const p = createOpenAIResponses({ model: 'gpt-5', maxTokens: 100, client });
    await expect(
      collect(
        p.send({
          system: 'S',
          messages: [
            {
              role: 'user',
              content: [{ type: 'video', uri: 'https://youtu.be/dQw4w9WgXcQ' }],
            },
          ],
        }),
      ),
    ).rejects.toThrow(/video input is not supported/);
  });

  /**
   * A dropped video part would produce a model answering confidently about footage it
   * never received, which reads as a hallucination rather than a configuration error.
   * The throw is the feature.
   */
  it('refuses a video part rather than silently dropping it', async () => {
    const client = spyClient();
    const p = createOpenAIResponses({ model: 'gpt-5', maxTokens: 100, client });
    await expect(
      collect(
        p.send({
          system: 'S',
          messages: [
            { role: 'user', content: [{ type: 'video', mediaType: 'video/mp4', data: 'AAAA' }] },
          ],
        }),
      ),
    ).rejects.toThrow(/video input is not supported/);
  });
});

/**
 * OpenRouter is a proxy: its own `error.message` describes the routing layer, and the
 * upstream's sentence is a JSON string in `error.metadata.raw`. Surfacing only the
 * outer one turns every distinct upstream rejection into the same "Provider returned
 * error" line, which is unactionable — the operator cannot tell a bad parameter from a
 * dead backend from an unsupported model.
 */
describe('openrouter error unwrapping', () => {
  /** The shape the OpenAI SDK hands us for a routed 400. */
  function routedError(rawBody, provider = 'Fireworks') {
    const err = new Error('400 Provider returned error');
    err.status = 400;
    err.error = {
      message: 'Provider returned error',
      code: 400,
      metadata: { provider_name: provider, raw: rawBody },
    };
    return err;
  }

  it('prefers the upstream sentence over the router placeholder', () => {
    const err = routedError(
      JSON.stringify({ error: { message: 'reasoning.effort is not supported for this model' } }),
    );
    const wrapped = wrapError(err, 'openrouter');
    expect(wrapped.message).toContain('reasoning.effort is not supported');
    expect(wrapped.message).not.toContain('Provider returned error');
  });

  it('names the backend that rejected it', () => {
    const wrapped = wrapError(routedError('{"error":{"message":"bad request"}}'), 'openrouter');
    expect(wrapped.message).toContain('[upstream: Fireworks]');
  });

  it('falls back to the raw string when it is not JSON', () => {
    const wrapped = wrapError(routedError('upstream connection timed out'), 'openrouter');
    expect(wrapped.message).toContain('upstream connection timed out');
  });

  it('keeps the full body in detail', () => {
    const wrapped = wrapError(routedError('{"error":{"message":"bad request"}}'), 'openrouter');
    expect(wrapped.detail).toBeTruthy();
  });

  it('reports no upstream for a plain provider error', () => {
    const err = new Error('400 Bad Request');
    err.status = 400;
    expect(unwrapError(err).upstream).toBeNull();
  });

  it('leaves a non-routed message unchanged', () => {
    const err = new Error('400 you must provide a model parameter');
    err.status = 400;
    const wrapped = wrapError(err, 'openai');
    expect(wrapped.message).toBe('openai: 400 you must provide a model parameter');
  });
});

describe('createGemini thinking enforcement and leaked-prefix stripping', () => {
  it('refuses construction when thinkingVisible is false', async () => {
    const { createGemini } = await import('../src/providers/gemini.js');
    expect(() =>
      createGemini({
        apiKey: 'AIza-fake',
        model: 'gemini-4-carbon',
        maxTokens: 4096,
        thinkingVisible: false,
      }),
    ).toThrow(/Gemini requires thinking enabled/);
  });

  it('always sends thinkingConfig.includeThoughts=true and strips leaked düşünceler header if present', async () => {
    const { createGemini } = await import('../src/providers/gemini.js');
    const calls = [];
    const fakeClient = {
      models: {
        async generateContentStream(params) {
          calls.push(params);
          return (async function* () {
            yield {
              candidates: [
                {
                  content: {
                    parts: [
                      { thought: true, text: 'structured reasoning' },
                      { text: ' düşünceler\nClean answer.\n```da_ops\n{"ops":[]}\n```' },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
              usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, thoughtsTokenCount: 10 },
            };
          })();
        },
      },
    };

    const g = createGemini({
      apiKey: 'AIza-fake',
      model: 'gemini-4-carbon',
      maxTokens: 4096,
      thinkingVisible: true,
      client: fakeClient,
    });

    const events = await collect(
      g.send({
        system: 'SYS',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      }),
    );

    expect(calls[0].config.thinkingConfig).toEqual({ includeThoughts: true });
    expect(events.filter((e) => e.t === 'thinking').map((e) => e.delta)).toEqual([
      'structured reasoning',
    ]);
    // Note: when `part.thought: true` already streamed on Part 0, Part 1 is already
    // post-thought text, though `splitLeakedGeminiText` also handles unflagged turns.
    expect(events.filter((e) => e.t === 'text').map((e) => e.delta).join('')).toContain(
      'Clean answer.\n```da_ops\n{"ops":[]}\n```',
    );
  });

  it('routes leaked sthought / 생각하는 과정: / 思考过程： reasoning onto thinking and splits cleanly at inline ```da_ops fences', async () => {
    const { createGemini } = await import('../src/providers/gemini.js');
    const calls = [];
    const fakeClient = {
      models: {
        async generateContentStream(params) {
          calls.push(params);
          return (async function* () {
            // Chunked across header + inline `da_ops` boundary, matching real Gemini 4 streams
            yield { candidates: [{ content: { parts: [{ text: ' 생각하는 ' }] } }] };
            yield {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text:
                          "과정:\nLet's inspect `splat_ops.py` right now!```da_ops\n" +
                          '{"ops":[{"op":"read","path":"a.py"}]}\n```',
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            };
          })();
        },
      },
    };

    const g = createGemini({
      apiKey: 'AIza-fake',
      model: 'gemini-4-carbon',
      maxTokens: 4096,
      effort: 'xhigh',
      thinkingVisible: true,
      client: fakeClient,
    });

    const events = await collect(
      g.send({
        system: 'SYS',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      }),
    );

    expect(calls[0].config.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'HIGH',
    });
    expect(events.filter((e) => e.t === 'thinking').map((e) => e.delta).join('').trim()).toBe(
      "Let's inspect `splat_ops.py` right now!",
    );
    expect(events.filter((e) => e.t === 'text').map((e) => e.delta).join('')).toBe(
      '```da_ops\n{"ops":[{"op":"read","path":"a.py"}]}\n```',
    );
  });

  it('splits leaked <ctrl95> prose glue (`...for the operator.Yes — ...`) into thinking + visible text and sanitizes prior history', async () => {
    const { createGemini } = await import('../src/providers/gemini.js');
    const calls = [];
    const fakeClient = {
      models: {
        async generateContentStream(params) {
          calls.push(params);
          return (async function* () {
            yield {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text:
                          'sthought\nCheck `TexCoord.Object` in `splat_ops.py` first. ' +
                          "Let's summarize concisely for the operator.Yes — P2 is complete and passing.",
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            };
          })();
        },
      },
    };

    const g = createGemini({
      apiKey: 'AIza-fake',
      model: 'gemini-4-hydrogen',
      maxTokens: 4096,
      effort: 'medium',
      thinkingVisible: true,
      client: fakeClient,
    });

    const events = await collect(
      g.send({
        system: 'SYS',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          {
            role: 'assistant',
            content: [
              {
                type: 'text',
                text:
                  " 생각하는 과정:\nOld leaked monologue before ops!```da_ops\n" +
                  '{"ops":[{"op":"read","path":"x.py"}]}\n```\n{% endraw %}\n',
              },
            ],
          },
          { role: 'user', content: [{ type: 'text', text: 'next' }] },
        ],
      }),
    );

    expect(calls[0].config.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'MEDIUM',
    });
    expect(events.filter((e) => e.t === 'thinking').map((e) => e.delta).join('')).toBe(
      "Check `TexCoord.Object` in `splat_ops.py` first. Let's summarize concisely for the operator.",
    );
    expect(events.filter((e) => e.t === 'text').map((e) => e.delta).join('')).toBe(
      'Yes — P2 is complete and passing.',
    );
    // Prior assistant turn in outgoing history has its entire leaked monologue + inline
    // fence glue + `{% endraw %}` stripped, leaving only the clean `da_ops` block!
    expect(calls[0].contents[1].parts[0].text.trim()).toBe(
      '```da_ops\n{"ops":[{"op":"read","path":"x.py"}]}\n```',
    );
  });

  it('strips post-fence {% endraw %} monologue and hallucinated [superseded da_ops ...] tail from both live streams and history', async () => {
    const { createGemini, splitLeakedGeminiText } = await import('../src/providers/gemini.js');
    const fakeClient = {
      models: {
        async generateContentStream() {
          return (async function* () {
            yield {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text:
                          " 생각하는 과정:\nLet's edit app.js!```da_ops\n" +
                          '{"ops":[{"op":"read","path":"app.js"}]}\n' +
                          '```\n' +
                          '{% endraw %}\n' +
                          'Wait — check one math detail in vsSrc BEFORE running tests!\n' +
                          '[superseded da_ops payload omitted — failed: op[2]…; nothing was applied]\n' +
                          "Let's see the batch result!\n",
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            };
          })();
        },
      },
    };

    const g = createGemini({
      apiKey: 'AIza-fake',
      model: 'gemini-4-carbon',
      maxTokens: 4096,
      thinkingVisible: true,
      client: fakeClient,
    });

    const events = await collect(
      g.send({
        system: 'SYS',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      }),
    );

    const visibleText = events.filter((e) => e.t === 'text').map((e) => e.delta).join('');
    const thinkingText = events.filter((e) => e.t === 'thinking').map((e) => e.delta).join('');

    expect(visibleText.trim()).toBe('```da_ops\n{"ops":[{"op":"read","path":"app.js"}]}\n```');
    expect(visibleText).not.toContain('endraw');
    expect(visibleText).not.toContain('superseded da_ops');
    expect(thinkingText).toContain("Let's edit app.js!");
    expect(thinkingText).toContain('Wait — check one math detail in vsSrc');

    // Also verify `splitLeakedGeminiText` (used for history & --resume) drops the tail cleanly
    const hist = splitLeakedGeminiText(
      " 생각하는 과정:\nPlan!```da_ops\n{\"ops\":[]}\n```\n{% endraw %}\nPost-fence self-talk\n[superseded da_ops payload omitted — failed: op[2]];\nLet's see!\n",
    );
    expect(hist.text.trim()).toBe('```da_ops\n{"ops":[]}\n```');
  });

  it('splits leaked sthought before numbered markdown headings (`### 1. ...`) without false-splitting on dotted code (`Modal.Dict`, `cfg.Provider`, ```` ``` ````)', async () => {
    const { createGemini, splitLeakedGeminiText } = await import('../src/providers/gemini.js');
    const rawTurn =
      'sthought\n' +
      'Check Modal.Dict, cfg.Provider, React.StrictMode, and model_specs.Spec first. ' +
      'Make sure Ripple did not close ```` ``` ```` before `--baffle:LIMITER_JS--`. ' +
      'Keep prose direct, technical, and dense.### 1. Read on Your Active Run\n\n' +
      'Clean visible answer.';

    const split = splitLeakedGeminiText(rawTurn);
    expect(split.leaked).toBe(true);
    expect(split.thinking).toContain('Check Modal.Dict, cfg.Provider');
    expect(split.thinking).toContain('Keep prose direct, technical, and dense.');
    expect(split.text).toBe('### 1. Read on Your Active Run\n\nClean visible answer.');

    // Also test streaming across mid-identifier chunk boundaries (`Modal.Di` + `ct...`)
    // and inline `da_ops` after a closed ```` ``` ```` span on the same line.
    const fakeClient = {
      models: {
        async generateContentStream() {
          return (async function* () {
            yield { candidates: [{ content: { parts: [{ text: 'sthought\nCheck Modal.Di' }] } }] };
            yield {
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text:
                          'ct and ```` ``` ```` handling!```da_ops\n' +
                          '{"ops":[{"op":"list","path":"src"}]}\n```',
                      },
                    ],
                  },
                  finishReason: 'STOP',
                },
              ],
            };
          })();
        },
      },
    };

    const g = createGemini({
      apiKey: 'AIza-fake',
      model: 'gemini-4-carbon',
      maxTokens: 4096,
      thinkingVisible: true,
      client: fakeClient,
    });
    const events = await collect(
      g.send({
        system: 'SYS',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
      }),
    );
    expect(events.filter((e) => e.t === 'thinking').map((e) => e.delta).join('').trim()).toBe(
      'Check Modal.Dict and ```` ``` ```` handling!',
    );
    expect(events.filter((e) => e.t === 'text').map((e) => e.delta).join('')).toBe(
      '```da_ops\n{"ops":[{"op":"list","path":"src"}]}\n```',
    );
  });
});

describe('cross-provider thinking controls, <think> splitting, and abort responsiveness', () => {
  it('maps Anthropic effort rungs safely, supports budget-thinking Claude 4.5, and degrades on 400', async () => {
    const { createAnthropic } = await import('../src/providers/anthropic.js');
    const calls = [];
    let mode = 'ok';
    const fakeClient = {
      messages: {
        stream(params) {
          calls.push(structuredClone(params));
          const callNo = calls.length;
          return {
            async *[Symbol.asyncIterator]() {
              if (mode === 'reject-max' && callNo === 1) {
                throw Object.assign(new Error('output_config.effort max not supported'), {
                  status: 400,
                });
              }
              yield {
                type: 'content_block_delta',
                delta: { type: 'thinking_delta', thinking: 'weighing trade-offs' },
              };
              yield {
                type: 'content_block_delta',
                delta: { type: 'text_delta', text: 'Ready.' },
              };
            },
            async finalMessage() {
              return {
                stop_reason: 'end_turn',
                usage: {
                  input_tokens: 100,
                  output_tokens: 30,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                },
              };
            },
          };
        },
      },
    };

    // 1. Adaptive model with xhigh -> mapped to 'high' (never invalid 'xhigh')
    const opus = createAnthropic({
      apiKey: 'sk-ant',
      model: 'claude-opus-5-5',
      maxTokens: 16384,
      effort: 'xhigh',
      thinkingVisible: true,
      client: fakeClient,
    });
    const ev1 = await collect(
      opus.send({ system: 'S', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }),
    );
    expect(calls[0].thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(calls[0].output_config).toEqual({ effort: 'high' });
    expect(ev1.find((e) => e.t === 'thinking')?.delta).toBe('weighing trade-offs');

    // 2. Non-Opus rejecting 'max' -> retries automatically at 'high'
    calls.length = 0;
    mode = 'reject-max';
    const sonnet5 = createAnthropic({
      apiKey: 'sk-ant',
      model: 'claude-sonnet-5',
      maxTokens: 16384,
      effort: 'max',
      thinkingVisible: true,
      client: fakeClient,
    });
    await collect(
      sonnet5.send({
        system: 'S',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0].output_config).toEqual({ effort: 'max' });
    expect(calls[1].output_config).toEqual({ effort: 'high' });

    // 3. Claude 4.5 uses `{ type: 'enabled', budget_tokens }` honoring liveCfg.thinkBudget
    calls.length = 0;
    mode = 'ok';
    const sonnet45 = createAnthropic({
      apiKey: 'sk-ant',
      model: 'claude-sonnet-4-5',
      maxTokens: 16384,
      effort: 'high',
      thinkingVisible: true,
      liveCfg: { maxTokens: 16384, thinkBudget: 4096 },
      client: fakeClient,
    });
    await collect(
      sonnet45.send({
        system: 'S',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    );
    expect(calls[0].thinking).toEqual({ type: 'enabled', budget_tokens: 4096 });
  });

  it('preserves OpenAI Responses reasoning.effort when an unverified org rejects reasoning.summary', async () => {
    const calls = [];
    const client = {
      responses: {
        async create(params) {
          calls.push(structuredClone(params));
          if (calls.length === 1) {
            throw Object.assign(
              new Error('Your organization must be verified to stream reasoning summary.'),
              { status: 400 },
            );
          }
          return REASONING_STREAM;
        },
      },
    };
    const adapter = createOpenAIResponses({
      apiKey: 'sk-test',
      model: 'gpt-5.1',
      maxTokens: 8192,
      effort: 'high',
      thinkingVisible: true,
      client,
    });
    await collect(
      adapter.send({
        system: 'S',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    );
    expect(calls).toHaveLength(2);
    expect(calls[0].reasoning).toEqual({ effort: 'high', summary: 'auto' });
    expect(calls[1].reasoning).toEqual({ effort: 'high' });
  });

  it('splits leading <think>...</think> tags in Chat Completions and falls back reasoning_effort none -> low', async () => {
    const { createOpenAI } = await import('../src/providers/openai.js');
    const calls = [];
    const client = {
      chat: {
        completions: {
          async create(params) {
            calls.push(structuredClone(params));
            if (params.reasoning_effort === 'none') {
              throw Object.assign(new Error('Invalid value: none for reasoning_effort'), {
                status: 400,
              });
            }
            return (async function* () {
              yield { choices: [{ delta: { content: '<thi' } }] };
              yield { choices: [{ delta: { content: 'nk>\nStep 1: check files.</th' } }] };
              yield {
                choices: [
                  {
                    delta: { content: 'ink>\nVisible answer mentioning <think> tag literally.' },
                    finish_reason: 'stop',
                  },
                ],
              };
            })();
          },
        },
      },
    };

    const grok = createOpenAI({
      apiKey: 'xai-test',
      model: 'grok-3-mini',
      name: 'grok',
      maxTokens: 8192,
      effort: 'high',
      thinkingVisible: true,
      liveCfg: { maxTokens: 8192, thinkBudget: 0 },
      client,
    });
    const events = await collect(
      grok.send({
        system: 'S',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    );
    expect(calls.map((c) => c.reasoning_effort)).toEqual(['none', 'low']);
    expect(events.filter((e) => e.t === 'thinking').map((e) => e.delta).join('')).toBe(
      'Step 1: check files.',
    );
    expect(events.filter((e) => e.t === 'text').map((e) => e.delta).join('')).toBe(
      'Visible answer mentioning <think> tag literally.',
    );
  });

  it('maps Gemini 2.5 thinkingBudget from liveCfg.thinkBudget and skipThink', async () => {
    const { createGemini } = await import('../src/providers/gemini.js');
    const calls = [];
    const fakeClient = {
      models: {
        async generateContentStream(req) {
          calls.push(structuredClone(req));
          return (async function* () {
            yield { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
          })();
        },
      },
    };
    const liveCfg = { maxTokens: 8192, thinkBudget: 2048 };
    const gem25 = createGemini({
      apiKey: 'AIza-test',
      model: 'gemini-2.5-flash',
      maxTokens: 8192,
      effort: 'high',
      thinkingVisible: true,
      liveCfg,
      client: fakeClient,
    });
    await collect(
      gem25.send({
        system: 'S',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    );
    expect(calls[0].config.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingBudget: 2048,
    });

    liveCfg.thinkBudget = 0;
    await collect(
      gem25.send({
        system: 'S',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
    );
    expect(calls[1].config.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });
});
