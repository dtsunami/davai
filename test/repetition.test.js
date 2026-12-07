/**
 * The degeneracy guard's detector. Pure function, tested on its own: the interesting
 * cases are all about what it must *not* fire on, and a false positive kills a turn.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent, detectRepetition } from '../src/agent/loop.js';
import { Ledger } from '../src/context/ledger.js';
import { Artifacts } from '../src/context/artifacts.js';
import { Sandbox } from '../src/agent/sandbox.js';
import { DaIgnore } from '../src/agent/daignore.js';
import { Journal } from '../src/agent/journal.js';
import { resolveModel } from '../src/config/models.js';

describe('detectRepetition', () => {
  it('catches a repeated line', () => {
    const unit = '    "cli": "node bin/notebookjs.js",\n';
    const hit = detectRepetition('some preamble\n' + unit.repeat(400));
    expect(hit).toBeTruthy();
    expect(hit.period).toBe(unit.length);
    expect(hit.unit).toBe(unit);
    expect(hit.repeats).toBeGreaterThanOrEqual(4);
  });

  it('catches a single repeated character', () => {
    const hit = detectRepetition('x'.repeat(5000));
    expect(hit?.period).toBe(1);
  });

  it('ignores ordinary prose', () => {
    const prose = Array.from({ length: 400 }, (_, i) => `line ${i} of a perfectly normal reply`).join('\n');
    expect(detectRepetition(prose)).toBeNull();
  });

  it('ignores a short burst of repetition', () => {
    const unit = 'la la la\n';
    expect(detectRepetition('prose '.repeat(400) + unit.repeat(20))).toBeNull();
  });

  it('ignores text shorter than the window', () => {
    expect(detectRepetition('ab'.repeat(200))).toBeNull();
  });

  it('ignores a long unit that has not repeated enough', () => {
    const unit = 'z'.repeat(600) + '\n';
    expect(detectRepetition(unit.repeat(10))).toBeNull();
  });
});

describe('the harness stops a runaway generation', () => {
  let base;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-repeat-'));
  });
  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  /**
   * Streams `unit` forever, honouring the abort signal the way a real adapter does.
   * Usage arrives before the collapse, which is the case the billing fix is about.
   */
  function loopingProvider(unit) {
    let aborted = false;
    return {
      get aborted() {
        return aborted;
      },
      async *send({ signal }) {
        yield { t: 'usage', in: 1000, out: 50, cacheRead: 0, cacheWrite: 0 };
        for (let i = 0; i < 100_000; i++) {
          if (signal?.aborted) {
            aborted = true;
            const e = new Error('aborted');
            e.cancelled = true;
            throw e;
          }
          yield { t: 'text', delta: unit };
          await Promise.resolve();
        }
      },
    };
  }

  function makeAgent(p) {
    const root = fs.realpathSync(base);
    const model = resolveModel('anthropic', 'claude-opus-5');
    const ledger = new Ledger({ limit: model.context, compactAt: 0.75 });
    ledger.setSystem('system prompt');
    return new Agent({
      cfg: {
        cwd: root,
        home: root,
        provider: 'anthropic',
        shellTimeout: 5000,
        roDirs: [],
        model,
        maxTokens: 32000,
      },
      provider: p,
      makeProvider: () => p,
      ledger,
      sandbox: new Sandbox({ cwd: root, roDirs: [], ignore: DaIgnore.fromDir(root) }),
      journal: new Journal({ dir: path.join(root, '.session') }),
      artifacts: new Artifacts(),
      log: { event: () => {}, addUsage: () => {}, addOps: () => {} },
    });
  }

  it('aborts the turn, names the cycle, and does not report it as a cancellation', async () => {
    const p = loopingProvider('    "desc": "desc",\n');
    const agent = makeAgent(p);
    const ev = { error: [], warning: [], cancelled: [], done: [] };
    for (const k of Object.keys(ev)) agent.on(k, (e) => ev[k].push(e ?? {}));

    await agent.run('do the thing');

    expect(p.aborted).toBe(true);
    expect(ev.cancelled).toEqual([]);
    expect(ev.done).toEqual([]);
    expect(ev.error).toHaveLength(1);
    expect(ev.error[0].message).toMatch(/repeating \d+-character cycle/);
    expect(ev.warning.some((w) => /output is repeating/.test(w.message))).toBe(true);
    expect(agent.degenerate?.channel).toBe('text');
  });

  it('bills the aborted turn rather than reporting it as free', async () => {
    const agent = makeAgent(loopingProvider('xy\n'));
    const usage = [];
    agent.on('usage', (u) => usage.push(u));
    // EventEmitter throws an unhandled 'error' event; the guard emits one by design.
    agent.on('error', () => {});

    await agent.run('do the thing');

    expect(usage).toHaveLength(1);
    expect(usage[0].out).toBe(50);
    expect(agent.stats.cost).toBeGreaterThan(0);
  });

  it('leaves the garbage out of context', async () => {
    const agent = makeAgent(loopingProvider('    "desc": "desc",\n'));
    agent.on('error', () => {});
    await agent.run('do the thing');
    const text = JSON.stringify(agent.ledger.toMessages());
    expect(text).not.toMatch(/"desc": "desc"/);
  });

  it('aborts a runaway phrase cycle in the thinking channel too (session 2368d0dbf2)', async () => {
    let aborted = false;
    const p = {
      async *send({ signal }) {
        yield { t: 'usage', in: 1000, out: 50, cacheRead: 0, cacheWrite: 0 };
        for (let i = 0; i < 10_000; i++) {
          if (signal?.aborted) {
            aborted = true;
            const e = new Error('aborted');
            e.cancelled = true;
            throw e;
          }
          yield { t: 'thinking', delta: '- `davai/src/harness/tx.js` — `opDaTx`.\n' };
          await Promise.resolve();
        }
      },
    };
    const agent = makeAgent(p);
    const errors = [];
    agent.on('error', (e) => errors.push(e));
    await agent.run('check progress');

    expect(aborted).toBe(true);
    expect(agent.degenerate?.channel).toBe('thinking');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/thinking, ~\d+ repeats/);
  });

  it('skips 100% duplicate read batches, collapses out-of-EOF read floods, and slides >10m throughput buckets without OOM', async () => {
    const { formatResults } = await import('../src/agent/ops/executor.js');
    const { ThroughputTracker } = await import('../src/ui/throughput.js');
    const { wrapTail } = await import('../src/ui/ThinkingBox.jsx');

    // 1. Out-of-EOF read flood collapser (34 slices past EOF -> 1 summary line)
    const eofFormatted = formatResults({
      status: 'ok',
      errors: [],
      results: [
        { index: 0, op: 'read', ok: true, result: { path: 'loop.js', lines: [1, 50], totalLines: 50, content: 'ok' } },
        ...Array.from({ length: 10 }, (_, k) => ({
          index: k + 1,
          op: 'read',
          ok: true,
          result: {
            path: 'loop.js',
            lines: [100 + k * 50, 50],
            totalLines: 50,
            content: '',
            note: `file has only 50 lines (requested start ${100 + k * 50})`,
          },
        })),
      ],
    });
    expect(eofFormatted).toContain('[2..10] read: 9 redundant out-of-EOF slice(s) on loop.js omitted');

    // 2. Duplicate read batch circuit breaker
    fs.writeFileSync(path.join(base, 'a.js'), 'export const x = 1;\n', 'utf8');
    let callN = 0;
    const dupProvider = {
      sent: [],
      async *send({ messages }) {
        this.sent.push(JSON.parse(JSON.stringify(messages)));
        const idx = callN++;
        if (idx === 0 || idx === 1) {
          yield { t: 'text', delta: '```da_ops\n{"ops":[{"op":"read","path":"a.js","lines":[1,20]}]}\n```' };
        } else {
          yield { t: 'text', delta: 'Synthesized from context.' };
        }
        yield { t: 'stop', reason: 'end_turn' };
      },
    };
    const agent = makeAgent(dupProvider);
    const warnings = [];
    agent.on('warning', (w) => warnings.push(w.message));
    await agent.run('inspect a.js');
    expect(warnings.some((w) => /skipped duplicate read batch/.test(w))).toBe(true);
    expect(JSON.stringify(dupProvider.sent[2])).toContain('[DUPLICATE_READS_SKIPPED]');

    // 3. ThroughputTracker >600s sliding window (never piles minutes into bucket[599] as 3885 tok/s!)
    const t0 = 1_000_000;
    const tracker = new ThroughputTracker({ bucketMs: 1000, maxBuckets: 10, startedAt: t0 });
    tracker.startTurn({ now: t0 });
    for (let sec = 0; sec < 25; sec++) {
      tracker.record('thinking', 'abcd '.repeat(16), t0 + sec * 1000);
    }
    const snap = tracker.snapshot(t0 + 24_500);
    expect(snap.currentTps).toBeLessThan(40);
    expect(snap.currentTps).toBeGreaterThan(10);

    // 4. ThinkingBox wrapTail stays O(1) on 150 KB buffers
    const huge = ('- `davai/src/harness/tx.js` — `opDaTx`.\n').repeat(4000);
    const lines = wrapTail(huge, 80, 6);
    expect(lines).toHaveLength(6);
  });
});