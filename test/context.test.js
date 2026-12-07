import { describe, it, expect } from 'vitest';
import { Ledger } from '../src/context/ledger.js';
import { Pastes, looksLikePaste } from '../src/context/pastes.js';
import { compact } from '../src/context/compact.js';
import { dropSegment, pinSegment, summarizeSegments, runCompact } from '../src/context/manage.js';
import { estimate, TokenCalibrator } from '../src/context/tokens.js';
import { createOpsFilter } from '../src/headless.js';

function makeLedger(limit = 10_000) {
  const l = new Ledger({ limit, compactAt: 0.75 });
  l.setSystem('system prompt');
  l.add({ type: 'grounding', label: 'grounding', role: 'user', text: 'project info' });
  return l;
}

describe('token estimation', () => {
  it('counts code more densely than prose', () => {
    const code = 'const x={a:1,b:[2,3]};func(x,()=>{return x.a+x.b[0];});';
    const prose = 'The quick brown fox jumps over the lazy dog again and again.';
    expect(estimate(code) / code.length).toBeGreaterThan(estimate(prose) / prose.length);
  });

  it('calibrates toward observed usage', () => {
    const c = new TokenCalibrator();
    c.observe(100, 130);
    expect(c.apply(100)).toBe(130);
    c.observe(100, 130);
    expect(c.apply(100)).toBeCloseTo(130, 0);
  });

  it('ignores implausible calibration samples', () => {
    const c = new TokenCalibrator();
    c.observe(100, 130);
    c.observe(100, 100_000); // ratio 1000 — bogus
    expect(c.apply(100)).toBe(130);
  });

  it('ignores a low outlier as well as a high one', () => {
    // One report far below the estimate must not drag the bar down for the rest of the
    // session; the EMA would need many turns to climb back.
    const c = new TokenCalibrator();
    c.observe(100, 130);
    c.observe(100, 5); // ratio 0.05 — bogus
    expect(c.apply(100)).toBe(130);
  });
});

describe('ledger', () => {
  it('collapses consecutive same-role segments into one message', () => {
    const l = makeLedger();
    l.add({ type: 'user', label: 'q', role: 'user', text: 'one' });
    l.add({ type: 'op-result', label: 'r', role: 'user', text: 'two' });
    l.add({ type: 'assistant', label: 'a', role: 'assistant', text: 'three' });
    const msgs = l.toMessages();
    expect(msgs).toHaveLength(2);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toHaveLength(3); // grounding + user + op-result
    expect(msgs[1].role).toBe('assistant');
  });

  it('preserves assistant thinking on rendered messages', () => {
    const l = makeLedger();
    l.add({ type: 'user', label: 'q', role: 'user', text: 'ping' });
    l.add({ type: 'assistant', label: 'a', role: 'assistant', text: 'pong', thinking: 'step 1' });
    const msgs = l.toMessages();
    expect(msgs[1].thinking).toBe('step 1');
  });

  it('always opens with a user turn', () => {
    const l = new Ledger({ limit: 1000 });
    l.setSystem('s');
    l.add({ type: 'assistant', label: 'a', role: 'assistant', text: 'leading assistant' });
    l.add({ type: 'user', label: 'u', role: 'user', text: 'hi' });
    expect(l.toMessages()[0].role).toBe('user');
  });

  it('refuses to drop grounding', () => {
    const l = makeLedger();
    const g = l.segments[0];
    expect(l.drop(g.id)).toBe(false);
    expect(l.segments).toHaveLength(1);
  });

  it('orders the breakdown by token count', () => {
    const l = makeLedger();
    l.add({ type: 'op-result', label: 'small', role: 'user', text: 'x' });
    l.add({ type: 'op-result', label: 'large', role: 'user', text: 'y'.repeat(5000) });
    const rows = l.breakdown();
    expect(rows[0].label).toBe('large');
    expect(rows[0].pct).toBeGreaterThan(rows[1].pct);
  });

  it('flags when compaction is due', () => {
    const l = makeLedger(1000);
    expect(l.shouldCompact).toBe(false);
    l.add({ type: 'op-result', label: 'big', role: 'user', text: 'z'.repeat(6000) });
    expect(l.shouldCompact).toBe(true);
  });
});

describe('compaction', () => {
  const deps = {
    cfg: { provider: 'anthropic' },
    makeProvider: () => ({
      async *send() {
        yield { t: 'text', delta: 'condensed summary' };
      },
    }),
  };

  it('evicts op-results before touching conversation turns', async () => {
    const l = makeLedger(2000);
    l.add({ type: 'user', label: 'q1', role: 'user', text: 'first question' });
    l.add({ type: 'assistant', label: 'a1', role: 'assistant', text: 'first answer' });
    const big = l.add({ type: 'op-result', label: 'huge read', role: 'user', text: 'x'.repeat(9000) });
    l.add({ type: 'user', label: 'q2', role: 'user', text: 'second question' });

    await compact(l, deps);
    expect(l.get(big.id)).toBeUndefined();
    expect(l.segments.some((s) => s.label === 'q1')).toBe(true);
  });

  it('never drops grounding', async () => {
    const l = makeLedger(500);
    l.add({ type: 'op-result', label: 'huge', role: 'user', text: 'x'.repeat(20000) });
    await compact(l, deps);
    expect(l.segments.some((s) => s.type === 'grounding')).toBe(true);
  });

  it('protects pinned segments', async () => {
    const l = makeLedger(1500);
    const pinned = l.add({
      type: 'op-result',
      label: 'keep me',
      role: 'user',
      text: 'y'.repeat(4000),
      pinned: true,
    });
    l.add({ type: 'op-result', label: 'drop me', role: 'user', text: 'z'.repeat(4000) });
    await compact(l, deps);
    expect(l.get(pinned.id)).toBeDefined();
  });

  it('summarizes old turns when evicting op-results is not enough', async () => {
    const l = makeLedger(800);
    for (let i = 0; i < 6; i++) {
      l.add({ type: 'user', label: `q${i}`, role: 'user', text: `question ${i} `.repeat(40) });
      l.add({ type: 'assistant', label: `a${i}`, role: 'assistant', text: `answer ${i} `.repeat(40) });
    }
    const result = await compact(l, deps);
    expect(result.actions.some((a) => a.includes('summarized'))).toBe(true);
    const summary = l.segments.find((s) => s.type === 'summary');
    expect(summary.part.text).toContain('condensed summary');
  });

  it('evicts earlier op-results inside the current multi-step exchange while keeping the latest op-result', async () => {
    const l = makeLedger(3000);
    l.add({ type: 'user', label: 'why repeated ops?', role: 'user', text: 'why?' });
    l.add({ type: 'assistant', label: 'read 1', role: 'assistant', text: '```da_ops\n{"ops":[]}\n```' });
    const r1 = l.add({ type: 'op-result', label: 'batch 1', role: 'user', text: 'a'.repeat(6000) });
    l.add({ type: 'assistant', label: 'read 2', role: 'assistant', text: '```da_ops\n{"ops":[]}\n```' });
    const r2 = l.add({ type: 'op-result', label: 'batch 2', role: 'user', text: 'b'.repeat(6000) });
    l.add({ type: 'assistant', label: 'read 3', role: 'assistant', text: '```da_ops\n{"ops":[]}\n```' });
    const r3 = l.add({ type: 'op-result', label: 'batch 3', role: 'user', text: 'c'.repeat(4000) });

    const res = await compact(l, deps);
    expect(res.freed).toBeGreaterThan(0);
    expect(l.get(r1.id)).toBeUndefined();
    expect(l.get(r2.id)).toBeUndefined();
    expect(l.get(r3.id)).toBeDefined();
    expect(l.tokens).toBeLessThanOrEqual(Math.floor(l.limit * (l.compactAt - 0.15)));
  });

  it('uses the active model id instead of gpt-5-mini when summarizing against a custom baseURL (--baffle)', async () => {
    const l = makeLedger(800);
    for (let i = 0; i < 6; i++) {
      l.add({ type: 'user', label: `q${i}`, role: 'user', text: `question ${i} `.repeat(40) });
      l.add({ type: 'assistant', label: `a${i}`, role: 'assistant', text: `answer ${i} `.repeat(40) });
    }
    const requestedModels = [];
    await compact(l, {
      cfg: {
        provider: 'openai',
        baseURL: 'http://127.0.0.1:8090/v1',
        model: { id: 'ripple-65b-preview' },
      },
      makeProvider: (m) => {
        requestedModels.push(m);
        return {
          async *send() {
            yield { t: 'text', delta: 'baffle summary' };
          },
        };
      },
    });
    expect(requestedModels).toEqual(['ripple-65b-preview']);
  });
});

describe('manual context management', () => {
  const deps = {
    cfg: { provider: 'anthropic' },
    makeProvider: () => ({
      async *send() {
        yield { t: 'text', delta: 'condensed summary' };
      },
    }),
  };

  it('places the summary where the oldest selected segment sat, whatever order the ids arrive in', async () => {
    const l = makeLedger();
    const a = l.add({ type: 'user', label: 'q1', role: 'user', text: 'small question' });
    const b = l.add({ type: 'assistant', label: 'a1', role: 'assistant', text: 'x'.repeat(4000) });
    const keep = l.add({ type: 'user', label: 'q2', role: 'user', text: 'later question' });

    // The web client sends breakdown() order — biggest first — so the largest segment
    // leads. Taking that as the anchor put the summary after `keep`, reordering the
    // conversation that toMessages() renders.
    await summarizeSegments(l, [b.id, a.id], deps);

    const labels = l.segments.map((s) => s.type);
    expect(labels).toEqual(['grounding', 'summary', 'user']);
    expect(l.segments[2].id).toBe(keep.id);
  });

  it('refuses to reshape the ledger while a compaction is in flight', async () => {
    // Over the limit, so compaction reaches step 3 and actually awaits the summarizer —
    // the only point at which the lock is observably held. A ledger under target frees
    // nothing and returns synchronously enough that there is no window to race.
    const l = makeLedger(800);
    const ids = [];
    for (let i = 0; i < 6; i++) {
      ids.push(l.add({ type: 'user', label: `q${i}`, role: 'user', text: `question ${i} `.repeat(40) }).id);
      ids.push(l.add({ type: 'assistant', label: `a${i}`, role: 'assistant', text: `answer ${i} `.repeat(40) }).id);
    }

    let announce;
    let unpark;
    const reached = new Promise((r) => { announce = r; });
    const parked = new Promise((r) => { unpark = r; });
    const slow = {
      cfg: { provider: 'anthropic' },
      makeProvider: () => ({
        async *send() {
          announce();
          await parked;
          yield { t: 'text', delta: 'condensed summary' };
        },
      }),
    };

    const first = runCompact(l, slow);
    await reached; // the summarizer is now parked, mid-compaction, holding the lock

    expect(l.compacting).toBe(true);
    await expect(runCompact(l, deps)).rejects.toMatchObject({ code: 'LEDGER_BUSY' });
    await expect(summarizeSegments(l, ids.slice(0, 2), deps)).rejects.toMatchObject({
      code: 'LEDGER_BUSY',
    });

    unpark();
    await first;
    expect(l.compacting).toBe(false);
    // Released, so the next one goes through rather than being refused forever.
    await expect(runCompact(l, deps)).resolves.toBeDefined();
  });

  it('refuses a selection with nothing summarizable in it', async () => {
    const l = makeLedger();
    const op = l.add({ type: 'op-result', label: 'read', role: 'user', text: 'contents' });
    await expect(summarizeSegments(l, [op.id], deps)).rejects.toThrow(/no summarizable/);
  });

  it('drops and pins through the same entry points the web routes use', () => {
    const l = makeLedger();
    const s = l.add({ type: 'user', label: 'q', role: 'user', text: 'hello' });
    expect(pinSegment(l, s.id, true)).toBe(true);
    expect(l.get(s.id).pinned).toBe(true);
    expect(dropSegment(l, s.id)).toBe(true);
    expect(l.get(s.id)).toBeUndefined();
    // Grounding is structural: the ledger refuses it regardless of which view asked.
    const grounding = l.segments.find((x) => x.type === 'grounding');
    expect(dropSegment(l, grounding.id)).toBe(false);
  });
});

describe('pastes', () => {
  it('stores multi-line pastes behind a placeholder', () => {
    const p = new Pastes();
    const c = p.capture('line one\nline two\nline three');
    expect(c.placeholder).toBe('[[paste#1: 3 lines]]');
    expect(p.get(1).lines).toBe(3);
  });

  it('passes single-line pastes through literally', () => {
    expect(new Pastes().capture('just one line')).toBeNull();
  });

  it('captures a paste whose lines are separated by bare CRs', () => {
    // Windows terminals send Enter as \r, so this is what a real paste looks like there.
    const p = new Pastes();
    const c = p.capture('line one\rline two\rline three');
    expect(c.placeholder).toBe('[[paste#1: 3 lines]]');
    expect(p.get(1).text).toBe('line one\nline two\nline three');
  });

  it('normalizes CRLF pastes to LF', () => {
    const p = new Pastes();
    p.capture('alpha\r\nbeta\r\n');
    expect(p.get(1).text).toBe('alpha\nbeta');
    expect(p.get(1).lines).toBe(2);
  });

  it('recognizes pasted input by any line break', () => {
    expect(looksLikePaste('a\rb')).toBe(true);
    expect(looksLikePaste('a\nb')).toBe(true);
    expect(looksLikePaste('a\r\nb')).toBe(true);
    expect(looksLikePaste('trailing break\r')).toBe(true);
    // A single keystroke is typing, whatever it is.
    expect(looksLikePaste('a')).toBe(false);
    expect(looksLikePaste('\r')).toBe(false);
    expect(looksLikePaste('')).toBe(false);
    expect(looksLikePaste('no breaks here')).toBe(false);
  });

  it('expands placeholders on submit', () => {
    const p = new Pastes();
    const c = p.capture('a\nb');
    const { text, referenced } = p.expand(`look at ${c.placeholder} please`);
    expect(text).toBe('look at [paste#1] please');
    expect(referenced).toHaveLength(1);
    expect(referenced[0].text).toBe('a\nb');
  });

  it('does not duplicate a paste referenced twice', () => {
    const p = new Pastes();
    const c = p.capture('a\nb');
    const { referenced } = p.expand(`${c.placeholder} and ${c.placeholder}`);
    expect(referenced).toHaveLength(1);
  });

  it('leaves an unknown placeholder visible rather than silently dropping it', () => {
    const { text, referenced } = new Pastes().expand('see [[paste#9: 4 lines]]');
    expect(text).toContain('[[paste#9');
    expect(referenced).toHaveLength(0);
  });
});

describe('headless ops filter', () => {
  it('suppresses da_ops blocks but keeps prose', () => {
    let out = '';
    const f = createOpsFilter((s) => (out += s));
    f.write('before\n```da_ops\n{"ops":[]}\n```\nafter\n');
    f.reset();
    expect(out).toBe('before\nafter\n');
  });

  it('keeps ordinary code fences', () => {
    let out = '';
    const f = createOpsFilter((s) => (out += s));
    f.write('```js\nconst x = 1;\n```\n');
    f.reset();
    expect(out).toContain('const x = 1;');
  });
});
