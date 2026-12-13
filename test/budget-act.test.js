import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatThinkBudget,
  parseOutBudget,
  parseThinkBudget,
  stepOutBudget,
  stepThinkBudget,
} from '../src/ui/budgets.js';
import { Agent } from '../src/agent/loop.js';
import { Ledger } from '../src/context/ledger.js';
import { Artifacts } from '../src/context/artifacts.js';
import { Sandbox } from '../src/agent/sandbox.js';
import { DaIgnore } from '../src/agent/daignore.js';
import { Journal } from '../src/agent/journal.js';
import { resolveModel } from '../src/config/models.js';
import { createOpenAI } from '../src/providers/openai.js';
import { createOpenAIResponses } from '../src/providers/openai-responses.js';
import { createGemini } from '../src/providers/gemini.js';
import { SessionBus } from '../src/session/bus.js';
import { createWebServer } from '../src/server/http.js';

describe('thinking & output budget ladders (budgets.js)', () => {
  it('parses and formats thinking and output budgets cleanly', () => {
    expect(parseThinkBudget('off')).toBe(0);
    expect(parseThinkBudget('0')).toBe(0);
    expect(parseThinkBudget('auto')).toBeNull();
    expect(parseThinkBudget('2k')).toBe(2048);
    expect(parseThinkBudget(512)).toBe(512);
    expect(parseThinkBudget('bogus')).toBeUndefined();

    expect(formatThinkBudget(0)).toBe('off');
    expect(formatThinkBudget(null)).toBe('auto');
    expect(formatThinkBudget(4096)).toBe('4.1k');

    expect(parseOutBudget('32k', 65536)).toBe(32768);
    expect(parseOutBudget('256k', 65536)).toBe(65536);
  });

  it('steps thinkBudget and maxTokens monotonically up and down', () => {
    expect(stepThinkBudget(null, -1)).toBe(4096);
    expect(stepThinkBudget(4096, -1)).toBe(2048);
    expect(stepThinkBudget(256, -1)).toBe(0);
    expect(stepThinkBudget(0, -1)).toBe(0);
    expect(stepThinkBudget(0, 1)).toBe(256);
    expect(stepThinkBudget(32768, 1)).toBeNull();

    expect(stepOutBudget(65536, -1, 65536)).toBe(32768);
    expect(stepOutBudget(32768, 1, 65536)).toBe(65536);
  });
});

describe('Agent actNow, mid-<think> preemptive steers, and thinkBudget auto-cutoff', () => {
  let base;
  let root;
  let deps;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-act-'));
    fs.mkdirSync(path.join(base, 'repo'), { recursive: true });
    root = fs.realpathSync(path.join(base, 'repo'));
    fs.writeFileSync(path.join(root, 'hello.txt'), 'world\n');

    deps = {
      sandbox: new Sandbox({ cwd: root, roDirs: [], ignore: DaIgnore.fromDir(root) }),
      journal: new Journal({ dir: path.join(base, 'session') }),
      artifacts: new Artifacts(),
      log: { event: () => {}, addUsage: () => {}, addOps: () => {}, stream: null, flight: null },
      cfg: {
        cwd: root,
        provider: 'openai',
        effort: 'high',
        maxTokens: 16384,
        thinkBudget: null,
        shellTimeout: 5000,
        yolo: false,
      },
    };
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('preempts a slow cloud <think> turn on actNow() and immediately re-fires with _skipThinkingOnce', async () => {
    const model = resolveModel('openai', 'gpt-5');
    const ledger = new Ledger({ limit: model.context, compactAt: 0.75 });
    ledger.setSystem('sys');

    const skipFlagsSeen = [];
    let notifyThinking;
    const thinkingStarted = new Promise((r) => {
      notifyThinking = r;
    });

    let callCount = 0;
    const provider = {
      async *send({ signal }) {
        callCount++;
        skipFlagsSeen.push(Boolean(agent.cfg._skipThinkingOnce));
        if (callCount === 1) {
          yield { t: 'thinking', delta: 'Pondering five different architectures at length...' };
          notifyThinking();
          await new Promise((_, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                const e = new Error('cancelled');
                e.cancelled = true;
                reject(e);
              },
              { once: true },
            );
          });
        } else {
          yield { t: 'text', delta: 'Direct answer right away.' };
          yield { t: 'usage', in: 120, out: 12, cacheRead: 0, cacheWrite: 0 };
          yield { t: 'stop', reason: 'end_turn' };
        }
      },
    };

    const agent = new Agent({
      ...deps,
      provider,
      makeProvider: () => provider,
      ledger,
      cfg: { ...deps.cfg, model },
    });

    const doneP = new Promise((r) => agent.on('done', r));
    const runTask = agent.run('give me a quick answer');
    await thinkingStarted;

    const actRes = agent.actNow('');
    expect(actRes).toEqual({ ok: true, mode: 'preempt-turn' });

    await runTask;
    const doneEv = await doneP;
    expect(doneEv.prose).toContain('Direct answer right away.');
    expect(skipFlagsSeen).toEqual([false, true]);
    expect(agent.cfg._skipThinkingOnce).toBeUndefined();
  });

  it('splices mid-<think> steers in-stream over onBridgeControl without aborting the turn', async () => {
    const model = resolveModel('openai', 'gpt-5');
    const ledger = new Ledger({ limit: model.context, compactAt: 0.75 });
    ledger.setSystem('sys');

    let notifyThinking;
    const thinkingStarted = new Promise((r) => {
      notifyThinking = r;
    });
    let releaseRest;
    const restGate = new Promise((r) => {
      releaseRest = r;
    });

    const bridgePayloads = [];
    const provider = {
      async *send() {
        yield { t: 'thinking', delta: 'Initial reasoning...' };
        notifyThinking();
        await restGate;
        yield { t: 'text', delta: 'Pivoted on KV cache immediately.' };
        yield { t: 'usage', in: 200, out: 15, cacheRead: 180, cacheWrite: 0 };
        yield { t: 'stop', reason: 'end_turn' };
      },
    };

    const agent = new Agent({
      ...deps,
      provider,
      makeProvider: () => provider,
      ledger,
      cfg: { ...deps.cfg, model },
    });
    agent.onBridgeControl = (payload) => {
      bridgePayloads.push(payload);
      return { ok: true, handledInStream: true };
    };

    let doneProse = '';
    agent.on('done', (d) => {
      doneProse = d.prose;
    });

    const runTask = agent.run('refactor module');
    await thinkingStarted;

    // Submitting a plain steer while `inThinkingPhase === true` automatically routes to `actNow`!
    const accepted = agent.steer('check hello.txt first');
    expect(accepted).toBe(true);
    expect(bridgePayloads).toEqual([{ action: 'act_now', steerNote: 'check hello.txt first' }]);

    releaseRest();
    await runTask;
    expect(doneProse).toContain('Pivoted on KV cache immediately.');
  });

  it('preempts immediately during silent server-side deliberation (before first delta) and on non-Baffle loopback 404s', async () => {
    const { sendBridgeControl } = await import('../src/ui/budgets.js');
    const model = resolveModel('grok', 'grok-4');
    const ledger = new Ledger({ limit: model.context, compactAt: 0.75 });
    ledger.setSystem('sys');

    // Stand up a dummy loopback HTTP server returning 404 on /v1/control (like Ollama/vLLM)
    const http = await import('node:http');
    const dummySrv = http.createServer((_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    });
    await new Promise((r) => dummySrv.listen(0, '127.0.0.1', r));
    const port = dummySrv.address().port;

    try {
      let notifyInFlight;
      const inFlight = new Promise((r) => {
        notifyInFlight = r;
      });
      let calls = 0;
      const provider = {
        async *send({ signal }) {
          calls++;
          if (calls === 1) {
            // Silent server-side thinking: 0 thinking deltas yielded before operator presses Act Now / steers!
            notifyInFlight();
            await new Promise((_, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  const e = new Error('cancelled');
                  e.cancelled = true;
                  reject(e);
                },
                { once: true },
              );
            });
          } else {
            yield { t: 'text', delta: 'Answered after silent-thinking preemption.' };
            yield { t: 'usage', in: 50, out: 10, cacheRead: 0, cacheWrite: 0 };
            yield { t: 'stop', reason: 'end_turn' };
          }
        },
      };

      const cfg = {
        ...deps.cfg,
        provider: 'grok',
        model,
        baseURL: `http://127.0.0.1:${port}/v1`,
        keys: { grok: 'xai-test' },
      };
      const agent = new Agent({
        ...deps,
        provider,
        makeProvider: () => provider,
        ledger,
        cfg,
      });
      const sessionObj = { cfg, agent };
      agent.onBridgeControl = (payload) => sendBridgeControl(sessionObj, payload);

      let doneProse = '';
      agent.on('done', (d) => {
        doneProse = d.prose;
      });

      const runTask = agent.run('solve hard problem');
      await inFlight;

      // Steer before ANY delta arrived while pointing at a non-Baffle localhost endpoint:
      // /v1/control returns 404, verifyPromise falls back to aborting streamController,
      // and the steer lands on turn 2 without hanging!
      expect(agent.inThinkingPhase).toBe(true);
      expect(agent.steer('just give the short summary')).toBe(true);

      await runTask;
      expect(calls).toBe(2);
      expect(doneProse).toBe('Answered after silent-thinking preemption.');
      expect(sessionObj._controlEndpointUnsupported).toBe(`http://127.0.0.1:${port}/v1`);
    } finally {
      await new Promise((r) => dummySrv.close(r));
    }
  });

  it('supports agent.nudge() both during deliberation (preempting) and during visible streaming (queued)', async () => {
    const model = resolveModel('anthropic', 'claude-opus-5');
    const ledger = new Ledger({ limit: model.context, compactAt: 0.75 });
    ledger.setSystem('sys');

    let notifyStreaming;
    const streamingStarted = new Promise((r) => {
      notifyStreaming = r;
    });
    let releaseTurn1;
    const turn1Gate = new Promise((r) => {
      releaseTurn1 = r;
    });

    let calls = 0;
    const provider = {
      async *send() {
        calls++;
        if (calls === 1) {
          yield { t: 'text', delta: 'Checked the files.' };
          notifyStreaming();
          await turn1Gate;
          yield { t: 'usage', in: 40, out: 8, cacheRead: 0, cacheWrite: 0 };
          yield { t: 'stop', reason: 'end_turn' };
        } else {
          yield { t: 'text', delta: 'Applied the nudged follow-up.' };
          yield { t: 'usage', in: 60, out: 8, cacheRead: 0, cacheWrite: 0 };
          yield { t: 'stop', reason: 'end_turn' };
        }
      },
    };

    const agent = new Agent({
      ...deps,
      provider,
      makeProvider: () => provider,
      ledger,
      cfg: { ...deps.cfg, provider: 'anthropic', model },
    });

    let doneProse = '';
    agent.on('done', (d) => {
      doneProse = d.prose;
    });

    const runTask = agent.run('inspect');
    await streamingStarted;
    const nudgeRes = agent.nudge('now run the tests too');
    expect(nudgeRes).toEqual({ ok: true, mode: 'queued-step', nudged: true });
    releaseTurn1();

    await runTask;
    expect(calls).toBe(2);
    expect(doneProse).toBe('Applied the nudged follow-up.');
  });
});

describe('provider liveCfg maxTokens & skipThink propagation', () => {
  it('propagates liveCfg.maxTokens and thinkBudget=0 to OpenAI Chat, OpenAI Responses, and Gemini', async () => {
    const liveCfg = { maxTokens: 8192, thinkBudget: 0 };

    // 1. OpenAI Chat Completions
    const chatCalls = [];
    const chatAdapter = createOpenAI({
      apiKey: 'sk-test',
      model: 'gpt-5',
      maxTokens: 32768,
      effort: 'high',
      liveCfg,
      client: {
        chat: {
          completions: {
            async create(params) {
              chatCalls.push(params);
              return (async function* () {
                yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] };
              })();
            },
          },
        },
      },
    });
    for await (const _ of chatAdapter.send({
      system: 'sys',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      /* drain */
    }
    expect(chatCalls[0].max_completion_tokens).toBe(8192);
    expect(chatCalls[0].reasoning_effort).toBe('none');

    // 2. OpenAI Responses
    const respCalls = [];
    const respAdapter = createOpenAIResponses({
      apiKey: 'sk-test',
      model: 'gpt-5',
      maxTokens: 32768,
      effort: 'high',
      thinkingVisible: true,
      liveCfg,
      client: {
        responses: {
          async create(params) {
            respCalls.push({ ...params });
            return (async function* () {
              yield { type: 'response.output_text.delta', delta: 'ok' };
              yield { type: 'response.completed', response: {} };
            })();
          },
        },
      },
    });
    for await (const _ of respAdapter.send({
      system: 'sys',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      /* drain */
    }
    expect(respCalls[0].max_output_tokens).toBe(8192);
    expect(respCalls[0].reasoning).toEqual({ effort: 'low' });

    // 3. Gemini
    const gemCalls = [];
    const gemAdapter = createGemini({
      apiKey: 'AIza-test',
      model: 'gemini-3-pro-preview',
      maxTokens: 65536,
      effort: 'high',
      thinkingVisible: true,
      liveCfg,
      client: {
        models: {
          async generateContentStream(req) {
            gemCalls.push(req);
            return (async function* () {
              yield {
                candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
              };
            })();
          },
        },
      },
    });
    for await (const _ of gemAdapter.send({
      system: 'sys',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      /* drain */
    }
    expect(gemCalls[0].config.maxOutputTokens).toBe(8192);
    expect(gemCalls[0].config.thinkingConfig.thinkingLevel).toBe('LOW');
  });
});

describe('web sidecar /api/budget and /api/act routes', () => {
  let server;
  let base;

  afterEach(async () => {
    if (server) await server.close();
    if (base) fs.rmSync(base, { recursive: true, force: true });
  });

  it('steps budgets via /api/budget and triggers agent.actNow via /api/act', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-web-budget-'));
    const { EventEmitter } = await import('node:events');
    const agent = new EventEmitter();
    agent.busy = true;
    agent.inThinkingPhase = true;
    agent.stats = { turns: 1, ops: 0, cost: 0 };
    const actCalls = [];
    agent.actNow = (steer) => {
      actCalls.push(steer);
      return { ok: true, mode: 'in-stream-kv' };
    };

    const session = {
      cfg: {
        cwd: base,
        provider: 'openai',
        model: { id: 'ripple-65b-preview', effort: true, maxOutput: 65536 },
        effort: 'high',
        thinkBudget: null,
        maxTokens: 65536,
        contextLimit: 131072,
        yolo: false,
      },
      agent,
      log: { id: 'w1', dir: base },
      sandbox: { writeRoot: base },
      ledger: {
        tokens: 500,
        limit: 131072,
        usage: 0.004,
        breakdown: () => [],
      },
    };
    const bus = new SessionBus({ agent, cfg: session.cfg });
    server = await createWebServer({
      session,
      bus,
      submit: async () => {},
      port: 0,
      host: '127.0.0.1',
      token: 'tok-secret',
    }).listen();

    const origin = new URL(server.url()).origin;
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer tok-secret',
    };

    const stepRes = await fetch(`${origin}/api/budget`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ step: { target: 'think', dir: 'down' } }),
    }).then((r) => r.json());
    expect(stepRes).toMatchObject({ ok: true, thinkBudget: 4096, thinkLabel: '4.1k' });

    const outRes = await fetch(`${origin}/api/budget`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ step: { target: 'out', dir: 'down' } }),
    }).then((r) => r.json());
    expect(outRes).toMatchObject({ ok: true, maxTokens: 32768 });

    const actRes = await fetch(`${origin}/api/act`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ steer: 'emit ops now' }),
    }).then((r) => r.json());
    expect(actRes).toEqual({ ok: true, mode: 'in-stream-kv' });
    expect(actCalls).toEqual(['emit ops now']);

    // Effort & thinking visibility updates via /api/budget
    const effRes = await fetch(`${origin}/api/budget`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ effort: 'medium', thinkingVisible: false }),
    }).then((r) => r.json());
    expect(effRes).toMatchObject({ ok: true, effort: 'medium', thinkingVisible: false });
    expect(session.cfg.effort).toBe('medium');
    expect(session.cfg.thinkingVisible).toBe(false);

    // /api/nudge routes to agent.nudge when busy
    const nudgeCalls = [];
    agent.nudge = (note, opts) => {
      nudgeCalls.push({ note, opts });
      return { ok: true, mode: 'in-stream-kv', nudged: true };
    };
    const nudgeRes = await fetch(`${origin}/api/nudge`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ note: 'emit da_ops now', preempt: true }),
    }).then((r) => r.json());
    expect(nudgeRes).toMatchObject({ ok: true, mode: 'in-stream-kv', nudged: true });
    expect(nudgeCalls).toEqual([{ note: 'emit da_ops now', opts: { preempt: true } }]);

    bus.detach();
  });
});