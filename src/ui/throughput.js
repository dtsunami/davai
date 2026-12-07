/**
 * Streaming throughput tracker & terminal plots.
 *
 * Tracks output token rate over time as thinking and text deltas arrive, bucketed into
 * 1-second intervals so stalls or sharp drops during complex structured generation
 * (e.g. large da_ops payloads) are immediately visible on the live sparkline and in the
 * /tps (ctrl+t) time-series chart.
 *
 * During streaming, deltas are converted to estimated tokens (`estimate(delta)`). When
 * the provider's authoritative `usage.out` arrives at turn-end, the turn's buckets are
 * rescaled so the area under the curve matches the exact billed output token count.
 */
import { estimate } from '../context/tokens.js';
import { billedInput } from '../providers/base.js';
import { glyphs } from './theme.js';

const BUCKET_MS = 1000;
const TYPING_TIMEOUT_MS = 5000;
/**
 * Phase ring size. Roughly two or three phases per agent step, so this is a few hundred
 * steps of drawable timeline; older phases are folded into `evictedTotals` so the
 * accumulator stays exact while the array stops growing without bound.
 */
const MAX_PHASES = 2000;
const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
const ASCII_SPARK = ['.', ':', '-', '=', '+', '*', '#', '@'];

const modernSpark = glyphs.bar === '█';

export class ThroughputTracker {
  /** @param {{bucketMs?: number, maxBuckets?: number, startedAt?: number, typingTimeoutMs?: number}} [opts] */
  constructor({
    bucketMs = BUCKET_MS,
    maxBuckets = 600,
    maxPhases = MAX_PHASES,
    startedAt = Date.now(),
    typingTimeoutMs = TYPING_TIMEOUT_MS,
  } = {}) {
    this.bucketMs = bucketMs;
    this.maxBuckets = maxBuckets;
    this.maxPhases = maxPhases;
    this.startedAt = startedAt;
    this.typingTimeoutMs = typingTimeoutMs;
    /**
     * Completed and active turns.
     *
     * `contextTokens` is the provider's billed input count for the turn, and `ttftMs` /
     * `durationMs` are the harness's own wall-clock measurements. Those three are what
     * the perf history is built from, so they are recorded here rather than derived from
     * the UI's delta-arrival timestamps, which a busy event loop can skew.
     *
     * @type {Array<{
     *   turn: number,
     *   model: string,
     *   provider: string,
     *   effort: string|null,
     *   maxTokens: number|null,
     *   contextLimit: number|null,
     *   startedAt: number,
     *   firstTokenAt: number|null,
     *   endedAt: number|null,
     *   buckets: Array<{t: number, tok: number, thinkTok: number, textTok: number, chars: number}>,
     *   rawTokens: number,
     *   actualTokens: number|null,
     *   scale: number,
     *   contextTokens: number|null,
     *   ttftMs: number|null,
     *   durationMs: number|null,
     * }>}
     */
    this.turns = [];
    this.active = null;
    /**
     * Committed session intervals (model, ops, user-typing, user-idle) up to the start of
     * the current wait or active phase.
     * @type {Array<{kind: 'model'|'ops'|'user-typing'|'user-idle', startedAt: number, endedAt: number, turn?: number, model?: string, provider?: string, effort?: string|null, ops?: number}>}
     */
    this.phases = [];
    /**
     * Time from phases that have aged out of the ring. The timeline is a bounded tail —
     * a long session accumulates a few thousand phases and no view can draw them — but
     * the totals have to stay exact, so an evicted phase's duration is banked here
     * instead of vanishing from the accumulator.
     */
    this.evictedTotals = { modelMs: 0, opsMs: 0, userTypingMs: 0, userIdleMs: 0 };
    this.phasesEvicted = 0;
    this.activeOps = null;
    this.waitStartedAt = startedAt;
    this.typingStartedAt = null;
    this.lastKeystrokeAt = null;
    this.keystrokes = 0;
  }

  /**
   * Commit one phase, evicting the oldest into `evictedTotals` once the ring is full.
   * @param {{kind: string, startedAt: number, endedAt: number}} phase
   */
  #pushPhase(phase) {
    this.phases.push(phase);
    while (this.phases.length > this.maxPhases) {
      const old = this.phases.shift();
      this.phasesEvicted++;
      const dur = Math.max(0, (old.endedAt || 0) - (old.startedAt || 0));
      if (old.kind === 'model') this.evictedTotals.modelMs += dur;
      else if (old.kind === 'ops') this.evictedTotals.opsMs += dur;
      else if (old.kind === 'user-typing') this.evictedTotals.userTypingMs += dur;
      else if (old.kind === 'user-idle') this.evictedTotals.userIdleMs += dur;
    }
  }

  /**
   * Flush any open user wait interval up to `now` into committed `user-idle` /
   * `user-typing` phases before starting a model or ops phase.
   */
  #closeUserWait(now) {
    if (this.typingStartedAt != null && this.lastKeystrokeAt != null) {
      const typingEnd = Math.min(now, this.lastKeystrokeAt + this.typingTimeoutMs);
      if (typingEnd > this.typingStartedAt) {
        this.#pushPhase({
          kind: 'user-typing',
          startedAt: this.typingStartedAt,
          endedAt: typingEnd,
        });
      }
      this.waitStartedAt = typingEnd;
      this.typingStartedAt = null;
      this.lastKeystrokeAt = null;
    }
    if (this.waitStartedAt != null && now > this.waitStartedAt) {
      this.#pushPhase({
        kind: 'user-idle',
        startedAt: this.waitStartedAt,
        endedAt: now,
      });
    }
    this.waitStartedAt = null;
  }

  /**
   * Record operator typing activity (REPL or browser composer).
   *
   * Keystrokes arriving within `typingTimeoutMs` (5s) of each other coalesce into a
   * single `*user-typing*` span; any longer gap splits into `*user-idle*` (afk / reading)
   * followed by a new `*user-typing*` span.
   */
  recordKeystroke(now = Date.now()) {
    this.keystrokes++;
    // While the agent is streaming or running ops, the session clock belongs to the work
    // in progress rather than waiting on the user.
    if (this.active || this.activeOps) return;
    if (this.waitStartedAt == null) this.waitStartedAt = now;

    if (this.lastKeystrokeAt != null && now - this.lastKeystrokeAt <= this.typingTimeoutMs) {
      this.lastKeystrokeAt = now;
      return;
    }

    if (this.typingStartedAt != null && this.lastKeystrokeAt != null) {
      const typingEnd = Math.min(now, this.lastKeystrokeAt + this.typingTimeoutMs);
      if (typingEnd > this.typingStartedAt) {
        this.#pushPhase({
          kind: 'user-typing',
          startedAt: this.typingStartedAt,
          endedAt: typingEnd,
        });
      }
      this.waitStartedAt = typingEnd;
    }

    if (now > this.waitStartedAt) {
      this.#pushPhase({
        kind: 'user-idle',
        startedAt: this.waitStartedAt,
        endedAt: now,
      });
    }
    this.typingStartedAt = now;
    this.lastKeystrokeAt = now;
    this.waitStartedAt = now;
  }

  /**
   * Start tracking a batch of ops (including any shell approval wait).
   * @param {{ops?: number, now?: number}} [info]
   */
  startOps({ ops = 1, now = Date.now() } = {}) {
    if (this.active && !this.active.endedAt) this.endTurn(now);
    if (this.activeOps) this.endOps(now);
    this.#closeUserWait(now);
    this.activeOps = { kind: 'ops', startedAt: now, ops };
  }

  endOps(now = Date.now()) {
    if (!this.activeOps) return;
    const endedAt = Math.max(this.activeOps.startedAt, now);
    this.#pushPhase({
      kind: 'ops',
      startedAt: this.activeOps.startedAt,
      endedAt,
      ops: this.activeOps.ops,
    });
    this.activeOps = null;
    this.waitStartedAt = endedAt;
  }

  /**
   * Start tracking a new assistant turn.
   * @param {{turn?: number, model?: string, provider?: string, effort?: string|null, maxTokens?: number|null, contextLimit?: number|null, now?: number}} [info]
   */
  startTurn({
    turn = this.turns.length + 1,
    model = '',
    provider = '',
    effort = null,
    maxTokens = null,
    contextLimit = null,
    now = Date.now(),
  } = {}) {
    if (this.active && !this.active.endedAt) {
      this.endTurn(now);
    }
    if (this.activeOps) {
      this.endOps(now);
    }
    this.#closeUserWait(now);
    const entry = {
      turn,
      model,
      provider,
      effort,
      maxTokens,
      contextLimit,
      startedAt: now,
      firstTokenAt: null,
      endedAt: null,
      bucketOffset: 0,
      buckets: [],
      rawTokens: 0,
      actualTokens: null,
      scale: 1,
      contextTokens: null,
      ttftMs: null,
      durationMs: null,
    };
    this.turns.push(entry);
    this.active = entry;
    return entry;
  }

  /**
   * Record a streamed delta.
   * @param {'thinking'|'text'} kind
   * @param {string} delta
   * @param {number} [now]
   */
  record(kind, delta, now = Date.now()) {
    if (!delta) return;
    if (!this.active) this.startTurn({ now });
    const t = this.active;
    if (t.firstTokenAt == null) t.firstTokenAt = now;

    // estimate() adds a per-line term that dominates a one-character delta, so short
    // fragments are counted at the estimator's own prose rate. Using a different rate
    // here made one turn's rawTokens mix two scales and the live rate step at the
    // boundary. Reconcile rescales the turn against the provider's count regardless.
    const tok = delta.length < 12 ? delta.length / 4.2 : estimate(delta);
    t.rawTokens += tok;

    const idx = Math.max(0, Math.floor((now - t.startedAt) / this.bucketMs));
    this.#advanceBucketsTo(t, idx);
    const localIdx = Math.max(0, Math.min(idx - (t.bucketOffset || 0), t.buckets.length - 1));
    const b = t.buckets[localIdx];
    if (b) {
      b.tok += tok;
      if (kind === 'thinking') b.thinkTok += tok;
      else b.textTok += tok;
      b.chars += delta.length;
    }
  }

  /**
   * Slide `t.buckets` forward up to `idx` so turns exceeding `maxBuckets` (10 min) never
   * pile minutes of tokens into the final bucket (`3884 tok/s` spike!).
   */
  #advanceBucketsTo(t, idx) {
    let curEnd = (t.bucketOffset || 0) + t.buckets.length;
    if (idx < curEnd) return;
    const gap = idx - curEnd + 1;
    if (gap > this.maxBuckets) {
      t.buckets.length = 0;
      t.bucketOffset = idx - this.maxBuckets + 1;
      curEnd = t.bucketOffset;
    }
    while (curEnd <= idx) {
      if (t.buckets.length >= this.maxBuckets) {
        t.buckets.shift();
        t.bucketOffset = (t.bucketOffset || 0) + 1;
      }
      t.buckets.push({
        t: t.startedAt + curEnd * this.bucketMs,
        tok: 0,
        thinkTok: 0,
        textTok: 0,
        chars: 0,
      });
      curEnd++;
    }
  }

  /**
   * Fill zero-token buckets up to `now` so a stall mid-stream visibly drops the plot to 0
   * rather than freezing the last non-zero bar.
   */
  tick(now = Date.now()) {
    const t = this.active;
    if (!t || t.endedAt || t.firstTokenAt == null) return;
    const idx = Math.max(0, Math.floor((now - t.startedAt) / this.bucketMs));
    this.#advanceBucketsTo(t, idx);
  }

  /**
   * Reconcile the turn's estimated buckets against the provider's reported output tokens.
   */
  reconcileUsage(usage) {
    const t = this.active || this.turns.at(-1);
    if (!t || !usage) return;
    // The context point is recorded even when the turn produced no output. A refusal or a
    // budget-blown turn still billed its input, and dropping it made the context axis
    // understate how full the window was. It is the billed prompt — cache reads included —
    // not the fresh part, which is the figure the provider and we actually agree on.
    const ctx = billedInput(usage);
    if (ctx) t.contextTokens = ctx;
    // Left null rather than 0 when the turn produced nothing: a refusal has no rate to
    // score, and every rollup treats a null as "count the turn, score it no rate" while a
    // 0 would add this turn's whole duration to the denominator and dilute the average.
    if (!usage.out) return;
    t.actualTokens = usage.out;
    if (t.rawTokens > 0) {
      const s = usage.out / t.rawTokens;
      if (Number.isFinite(s) && s > 0.1 && s < 10) t.scale = s;
    }
  }

  /**
   * Attach the harness's own wall-clock timing to the turn that just finished.
   *
   * The tracker's delta-arrival timestamps are good enough to drive a live display, but
   * these are the numbers that went into the session log, and the display should not
   * disagree with the record.
   * `effort` is corrected here too. startTurn() records the level the session was
   * configured for; a turn whose whole budget went to reasoning is retried a notch lower,
   * and the log records the level it actually ran at. Without this the plot's tooltip and
   * the session log disagree about the same turn.
   *
   * @param {{ttftMs?: number|null, durationMs?: number|null, effort?: string|null}} [timing]
   */
  applyTiming({ ttftMs = null, durationMs = null, effort } = {}) {
    const t = this.active || this.turns.at(-1);
    if (!t) return;
    if (ttftMs != null) t.ttftMs = ttftMs;
    if (durationMs != null) t.durationMs = durationMs;
    if (effort !== undefined) t.effort = effort;
  }

  endTurn(now = Date.now()) {
    if (!this.active) return;
    this.tick(now);
    const t = this.active;
    const endedAt = Math.max(t.startedAt, now);
    t.endedAt = endedAt;
    this.#pushPhase({
      kind: 'model',
      startedAt: t.startedAt,
      endedAt,
      turn: t.turn,
      model: t.model,
      provider: t.provider,
      effort: t.effort ?? null,
    });
    this.active = null;
    this.waitStartedAt = endedAt;
  }

  /**
   * Overall session time accumulator and continuous phase timeline from session start
   * through `now`, including waiting on the user (`user-typing` when keystrokes arrive
   * every few seconds, `user-idle` when afk / quiet).
   */
  sessionSummary(now = Date.now()) {
    const phases = [...this.phases];
    let state = 'user-idle';

    if (this.active) {
      state = 'model';
      if (now >= this.active.startedAt) {
        phases.push({
          kind: 'model',
          startedAt: this.active.startedAt,
          endedAt: now,
          turn: this.active.turn,
          model: this.active.model,
          provider: this.active.provider,
          effort: this.active.effort ?? null,
          active: true,
        });
      }
    } else if (this.activeOps) {
      state = 'ops';
      if (now >= this.activeOps.startedAt) {
        phases.push({
          kind: 'ops',
          startedAt: this.activeOps.startedAt,
          endedAt: now,
          ops: this.activeOps.ops,
          active: true,
        });
      }
    } else {
      let waitStart = this.waitStartedAt ?? this.startedAt;
      if (this.typingStartedAt != null && this.lastKeystrokeAt != null) {
        const typingEnd = Math.min(now, this.lastKeystrokeAt + this.typingTimeoutMs);
        if (typingEnd >= this.typingStartedAt) {
          const isTypingNow = now - this.lastKeystrokeAt <= this.typingTimeoutMs;
          phases.push({
            kind: 'user-typing',
            startedAt: this.typingStartedAt,
            endedAt: typingEnd,
            ...(isTypingNow ? { active: true } : {}),
          });
          if (isTypingNow) state = 'user-typing';
        }
        waitStart = typingEnd;
      }
      if (now > waitStart && state !== 'user-typing') {
        phases.push({
          kind: 'user-idle',
          startedAt: waitStart,
          endedAt: now,
          active: true,
        });
      }
    }

    // Seeded from what the phase ring has already discarded, so trimming the timeline
    // never silently shortens the session.
    const totals = { ...this.evictedTotals };
    for (const p of phases) {
      const dur = Math.max(0, (p.endedAt || now) - (p.startedAt || now));
      if (p.kind === 'model') totals.modelMs += dur;
      else if (p.kind === 'ops') totals.opsMs += dur;
      else if (p.kind === 'user-typing') totals.userTypingMs += dur;
      else if (p.kind === 'user-idle') totals.userIdleMs += dur;
    }

    const elapsedMs = Math.max(
      0,
      now - this.startedAt,
      totals.modelMs + totals.opsMs + totals.userTypingMs + totals.userIdleMs,
    );

    return {
      startedAt: this.startedAt,
      now,
      elapsedMs,
      state,
      keystrokes: this.keystrokes,
      totals,
      phases,
      phasesEvicted: this.phasesEvicted,
    };
  }

  /**
   * Instantaneous tok/s over the trailing `windowMs` (default 3s), plus turn average,
   * peak, minimum non-zero trough, and recent per-second series for sparklines.
   */
  snapshot(now = Date.now(), { seriesPoints = 24, turnIndex = -1 } = {}) {
    const t =
      turnIndex >= 0
        ? this.turns[turnIndex]
        : this.active || this.turns.at(-1) || null;
    if (!t) {
      return {
        turn: 0,
        model: '',
        provider: '',
        contextTokens: null,
        active: false,
        currentTps: 0,
        avgTps: 0,
        peakTps: 0,
        lowTps: 0,
        totalTokens: 0,
        ttftMs: null,
        durationMs: 0,
        series: [],
        buckets: [],
      };
    }

    if (t === this.active) this.tick(now);

    const endMs = t.endedAt || now;
    const durationMs = t.durationMs ?? Math.max(0, endMs - t.startedAt);
    // The harness's measured value wins where we have it. The first delta we saw is the
    // same instant to within a frame, and while a turn is still running it is all there is.
    const ttftMs =
      t.ttftMs ?? (t.firstTokenAt != null ? Math.max(0, t.firstTokenAt - t.startedAt) : null);
    const streamMs =
      t.firstTokenAt != null ? Math.max(250, endMs - t.firstTokenAt) : Math.max(250, durationMs);
    const scale = t.scale || 1;
    const perSecScale = (1000 / this.bucketMs) * scale;

    const rates = t.buckets.map((b) => ({
      t: b.t,
      tps: b.tok * perSecScale,
      thinkTps: b.thinkTok * perSecScale,
      textTps: b.textTok * perSecScale,
    }));

    // Trailing 3-bucket weighted rate while active; last 2 buckets when finished.
    const tail = rates.slice(-3);
    let currentTps = 0;
    if (tail.length) {
      const weights = tail.length === 3 ? [0.2, 0.3, 0.5] : tail.length === 2 ? [0.4, 0.6] : [1];
      currentTps = tail.reduce((acc, r, i) => acc + r.tps * weights[i], 0);
    }

    const totalTokens = Math.round(t.actualTokens ?? t.rawTokens * scale);
    const avgTps = totalTokens > 0 ? totalTokens / (streamMs / 1000) : 0;

    // Exclude the pre-TTFT waiting buckets when computing peak/low streaming rates.
    const rawFirstIdx =
      t.firstTokenAt != null
        ? Math.max(0, Math.floor((t.firstTokenAt - t.startedAt) / this.bucketMs))
        : 0;
    const firstIdx = Math.max(0, rawFirstIdx - (t.bucketOffset || 0));
    const activeRates = rates.slice(firstIdx).map((r) => r.tps);
    const peakTps = activeRates.length ? Math.max(...activeRates) : 0;
    // Skip the very first and last partial buckets for the trough calculation if we have >2 buckets.
    const interior = activeRates.length > 2 ? activeRates.slice(1, -1) : activeRates;
    const lowTps = interior.length ? Math.min(...interior) : 0;

    const series = rates.slice(-seriesPoints).map((r) => r.tps);

    return {
      turn: t.turn,
      model: t.model,
      provider: t.provider || '',
      contextTokens: t.contextTokens,
      active: t === this.active && !t.endedAt,
      currentTps,
      avgTps,
      peakTps,
      lowTps,
      totalTokens,
      ttftMs,
      durationMs,
      series,
      buckets: rates,
    };
  }
}

/**
 * Render a compact 1-line sparkline of tok/s values.
 * @param {number[]} values
 * @param {{width?: number, max?: number}} [opts]
 * @returns {string}
 */
export function renderSparkline(values, { width = 16, max = 0 } = {}) {
  if (!values || !values.length) return '';
  const slice = values.slice(-width);
  const ceiling = Math.max(max, ...slice, 1);
  const chars = modernSpark ? SPARK_CHARS : ASCII_SPARK;
  return slice
    .map((v) => {
      if (v <= 0) return modernSpark ? '·' : '.';
      const idx = Math.min(
        chars.length - 1,
        Math.max(0, Math.floor((v / ceiling) * (chars.length - 1))),
      );
      return chars[idx];
    })
    .join('');
}

/**
 * Render a multi-row ASCII/Unicode chart of tok/s over time.
 * Distinguishes thinking vs text output and marks slowdown troughs.
 *
 * @param {Array<{tps: number, thinkTps?: number, textTps?: number}>} buckets
 * @param {{width?: number, height?: number}} [opts]
 * @returns {{lines: Array<{label: string, cells: Array<{ch: string, kind: 'think'|'text'|'low'|'empty'}>}>, maxTps: number, spanSec: number}}
 */
export function buildThroughputChart(buckets, { width = 56, height = 8 } = {}) {
  const cols = Math.max(10, Math.min(width, buckets.length || 1));
  const resampled = resampleBuckets(buckets, cols);
  const maxTps = Math.max(10, ...resampled.map((b) => b.tps));
  const avgTps =
    resampled.length > 0
      ? resampled.reduce((s, b) => s + b.tps, 0) / resampled.length
      : 0;

  const lines = [];
  for (let row = height - 1; row >= 0; row--) {
    const rowBottom = (row / height) * maxTps;
    const rowTop = ((row + 1) / height) * maxTps;
    const label =
      row === height - 1
        ? `${Math.round(maxTps)}`
        : row === Math.floor(height / 2)
          ? `${Math.round(maxTps / 2)}`
          : row === 0
            ? '0'
            : '';

    const cells = resampled.map((b) => {
      if (b.tps <= rowBottom) return { ch: ' ', kind: 'empty' };
      const fill = Math.min(1, (b.tps - rowBottom) / Math.max(1e-6, rowTop - rowBottom));
      const chars = modernSpark ? SPARK_CHARS : ASCII_SPARK;
      const idx = Math.min(chars.length - 1, Math.max(0, Math.ceil(fill * (chars.length - 1))));
      const ch = fill >= 0.95 ? (modernSpark ? '█' : '#') : chars[idx];
      // Highlight steep drops (< 40% of average once streaming is underway) in warn color.
      const isLow = avgTps > 15 && b.tps > 0 && b.tps < avgTps * 0.45;
      const kind = isLow ? 'low' : b.thinkTps > b.textTps ? 'think' : 'text';
      return { ch, kind };
    });

    lines.push({ label: label.padStart(5), cells });
  }

  return {
    lines,
    maxTps,
    spanSec: buckets.length,
  };
}

function resampleBuckets(buckets, targetCols) {
  if (!buckets.length) return [];
  if (buckets.length <= targetCols) return buckets;
  const out = [];
  const step = buckets.length / targetCols;
  for (let i = 0; i < targetCols; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    const slice = buckets.slice(start, end);
    const avg = (fn) => slice.reduce((s, x) => s + fn(x), 0) / slice.length;
    out.push({
      tps: avg((x) => x.tps),
      thinkTps: avg((x) => x.thinkTps || 0),
      textTps: avg((x) => x.textTps || 0),
    });
  }
  return out;
}

/**
 * Roll the session's completed turns up per model.
 *
 * Deliberately the same shape as `rollup()` in session/perf.js, so the pane renders live
 * and on-disk history with one component. A turn with no measured duration contributes
 * its tokens and its context point but no rate, rather than being scored as instant.
 *
 * @param {Array<object>} turns
 */
export function byModel(turns) {
  /** @type {Map<string, any>} */
  const groups = new Map();
  for (const t of turns) {
    if (t.endedAt == null) continue; // still streaming: no final figures yet
    const key = `${t.provider || '?'}/${t.model || '?'}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        provider: t.provider || '',
        model: t.model || '',
        turns: 0,
        outTokens: 0,
        streamMs: 0,
        peakTps: 0,
        ttftSum: 0,
        ttftN: 0,
        ctxLo: null,
        ctxHi: null,
      };
      groups.set(key, g);
    }
    const durationMs = t.durationMs ?? Math.max(0, t.endedAt - t.startedAt);
    const ttftMs = t.ttftMs ?? null;
    const streamMs = Math.max(1, durationMs - (ttftMs || 0));
    const out = t.actualTokens;

    g.turns++;
    if (out != null) {
      g.outTokens += out;
      g.streamMs += streamMs;
      g.peakTps = Math.max(g.peakTps, out / (streamMs / 1000));
    }
    if (ttftMs != null) {
      g.ttftSum += ttftMs;
      g.ttftN++;
    }
    if (t.contextTokens) {
      g.ctxLo = g.ctxLo == null ? t.contextTokens : Math.min(g.ctxLo, t.contextTokens);
      g.ctxHi = g.ctxHi == null ? t.contextTokens : Math.max(g.ctxHi, t.contextTokens);
    }
  }
  return [...groups.values()]
    .map((g) => ({
      key: g.key,
      provider: g.provider,
      model: g.model,
      turns: g.turns,
      outTokens: g.outTokens,
      avgTps: g.streamMs > 0 ? g.outTokens / (g.streamMs / 1000) : 0,
      peakTps: g.peakTps,
      avgTtftMs: g.ttftN ? g.ttftSum / g.ttftN : null,
      contextRange: g.ctxLo != null ? [g.ctxLo, g.ctxHi] : null,
    }))
    .sort((a, b) => b.turns - a.turns || b.avgTps - a.avgTps);
}

/**
 * One point per completed turn: the rate it ran at against the context it ran with.
 *
 * Time is the axis that shows a stall; context is the axis that explains a drift. This is
 * what answers "is it slow because the conversation got long, or is it slow at 4k too?" —
 * and those two have completely different remedies, so it is worth being able to tell.
 *
 * @param {Array<object>} turns
 * @returns {Array<{ctx: number, tps: number, model: string, provider: string}>}
 */
export function byContextSeries(turns) {
  const out = [];
  for (const t of turns) {
    if (t.endedAt == null) continue;
    if (!t.contextTokens || !t.actualTokens) continue;
    const durationMs = t.durationMs ?? Math.max(0, t.endedAt - t.startedAt);
    const streamMs = Math.max(1, durationMs - (t.ttftMs || 0));
    out.push({
      ctx: t.contextTokens,
      tps: t.actualTokens / (streamMs / 1000),
      model: t.model || '',
      provider: t.provider || '',
    });
  }
  return out;
}

/**
 * Bin context-vs-rate points into a readable trend.
 *
 * Bins are log-spaced because context grows multiplicatively and the interesting range
 * spans two orders of magnitude: 2k and 4k are worth separating, 100k and 102k are not.
 * A bin with a single point is still shown — flagged, so a one-turn "trend" is not read
 * as one.
 *
 * @param {Array<{ctx: number, tps: number}>} points
 * @param {{bins?: number}} [opts]
 * @returns {Array<{lo: number, hi: number, avgTps: number, n: number, sparse: boolean}>}
 */
export function buildContextTrend(points, { bins = 9 } = {}) {
  const live = points.filter((p) => p.ctx > 0 && p.tps > 0);
  if (!live.length) return [];

  const lo = Math.min(...live.map((p) => p.ctx));
  const hi = Math.max(...live.map((p) => p.ctx));
  // Everything landed in one narrow band: one bin, rather than nine empty ones.
  if (hi - lo < lo * 0.1) {
    return [
      {
        lo,
        hi,
        avgTps: live.reduce((s, p) => s + p.tps, 0) / live.length,
        n: live.length,
        sparse: live.length < 3,
      },
    ];
  }

  const logLo = Math.log2(lo);
  const logHi = Math.log2(hi);
  const step = (logHi - logLo) / bins;
  const buckets = Array.from({ length: bins }, () => []);

  for (const p of live) {
    const i = Math.min(bins - 1, Math.max(0, Math.floor((Math.log2(p.ctx) - logLo) / step)));
    buckets[i].push(p);
  }

  return buckets
    .map((b, i) => {
      if (!b.length) return null;
      return {
        lo: 2 ** (logLo + i * step),
        hi: 2 ** (logLo + (i + 1) * step),
        avgTps: b.reduce((s, p) => s + p.tps, 0) / b.length,
        n: b.length,
        sparse: b.length < 3,
      };
    })
    .filter(Boolean);
}