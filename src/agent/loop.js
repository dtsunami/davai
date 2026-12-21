/**
 * The harness (req 8, 11). Hand-rolled: no agent framework.
 *
 *   stream a turn -> scan for fenced blocks -> execute ops -> feed results back
 *
 * The loop owns all state. The UI is a view over it, which is what makes headless
 * mode free and the whole thing testable without a terminal.
 */
import { EventEmitter } from 'node:events';
import { extract } from './parser.js';
import { normalizeBatch } from './ops/schema.js';
import { executeBatch, formatResults } from './ops/executor.js';
import { opTx } from './ops/tx.js';
import { DEFAULT_PROMPTS, opsResultPrompt, repairPrompt, steerPrompt } from './prompt.js';
import { describeNative, nativeCallPrompt, resolveNativeCalls, salvageNote } from './native.js';
import { compact } from '../context/compact.js';
import { costOf, isPriceEstimated } from '../config/models.js';
import { billedInput, describeParts } from '../providers/base.js';

const MAX_REPAIRS = 2;
const MAX_STEPS = 60;
const MAX_NUDGES = 2;
/** Empty turns tolerated in a row before the run is stopped. */
const MAX_EMPTY = 2;
/** Mid-stream timeout/drop stalls tolerated in a row via a recovery nudge. */
const MAX_STREAM_NUDGES = 1;
const MAX_PROVIDER_RETRIES = 2;
const RETRY_BASE_MS = 1000;
const RETRY_CAP_MS = 30_000;
/**
 * One step down the effort ladder, for a turn that reasoned its whole budget away.
 * Caveat: the OpenAI-shaped adapters collapse both xhigh and max onto "high"
 * (providers/base.js), so from max the first step is invisible there and only the second
 * one bites. Worth knowing, not worth special-casing — the default effort is "high",
 * where the first step is real on every provider.
 */
const LOWER_EFFORT = { max: 'high', xhigh: 'high', high: 'medium', medium: 'low', low: null };
const MAX_EFFORT_DEMOTIONS = 2;

/**
 * Degeneracy guard. Every other brake in this file is a step-boundary check, so a
 * generation that collapses into a repeating cycle runs until max_tokens or until the
 * operator presses esc — paid for at the full output rate the whole way.
 *
 * WINDOW is the tail examined, PROBE the hook used to find the previous occurrence of
 * that tail, MAX_PERIOD the longest cycle treated as degenerate, and CHECK_EVERY how
 * much new text may arrive between checks. The guard therefore trips after roughly
 * WINDOW + CHECK_EVERY characters of repetition, not at the first one: a brake that
 * fires on three identical lines would fire on legitimate output.
 */
const REPEAT_WINDOW = 2048;
const REPEAT_PROBE = 64;
const REPEAT_MAX_PERIOD = 512;
const REPEAT_MIN_REPEATS = 4;
const REPEAT_CHECK_EVERY = 1024;

/**
 * First-person intent phrasing. A turn that ends on one of these and carries no ops is
 * an announcement, not an answer.
 */
const INTENT =
  /\b(?:i'?ll|i will|i'?m going to|i am going to|let me|let'?s|first,? i|next,? i|now i'?ll)\b/i;

/**
 * Every event the harness emits.
 *
 * A list in code rather than a comment because the comment version rotted: `nudge`,
 * `thinking` and `retry` were all emitted for a while with nothing listening, and the
 * docstring said so without anything checking. test/events.test.js holds this against the
 * front ends, so an event added here with no consumer fails the suite instead of going
 * quietly nowhere.
 */
export const EVENTS = [
  'turn-start',
  'thinking',
  'text',
  'turn-end',
  'usage',
  'ops-parsed',
  'ops-result',
  'artifact',
  'approval-request',
  'compact-start',
  'compact-done',
  'nudge',
  'retry',
  'steer-queued',
  'steered',
  'tx-queued',
  'tx-applied',
  'prompts-applied',
  'repair',
  'warning',
  'cancelled',
  'error',
  'done',
];
export class Agent extends EventEmitter {
  /**
   * @param {{cfg: object, provider: object, makeProvider: Function, ledger: object,
   *          sandbox: object, journal: object, artifacts: object, log: object}} deps
   */
  constructor(deps) {
    super();
    Object.assign(this, deps);
    // Resolved once by loadConfig; DEFAULT_PROMPTS keeps the agent constructible from
    // a bare cfg, as the tests do.
    this.prompts = deps.cfg?.prompts || DEFAULT_PROMPTS;
    this.busy = false;
    this.controller = null;
    this.streamController = null;
    this.inThinkingPhase = false;
    this.preemptReason = null;
    // nudges/nudgesWasted measure the stalled() heuristic: a nudge that produced ops was
    // a real stall caught, one that produced another bare conclusion was a false
    // positive and cost a turn. The rule is English-only regex matching, so the only
    // honest way to know whether it earns its keep is to count.
    // nativeCalls counts every native tool call a model made; nativeSalvaged, the turns
    // whose calls ran as a da_ops batch. Together they say how much a model leans on it.
    this.stats = {
      turns: 0,
      ops: 0,
      cost: 0,
      malformed: 0,
      nudges: 0,
      nudgesWasted: 0,
      nativeCalls: 0,
      nativeSalvaged: 0,
      effortDemotions: 0,
    };
    /** Operator text typed mid-run, applied at the next step boundary. */
    this.steers = [];
    /** Operator `tx` snippets typed mid-run, applied atomically at the next step boundary. */
    this.pendingTx = [];
    /** Chronological session log of both agent and operator `tx` REPL executions. */
    this.txHistory = [];
    this.nextTxSeq = 1;
    /**
     * Set by the degeneracy guard when it aborts a turn. The abort itself goes through
     * cancel(), so this is how run() tells a runaway generation from an operator's esc.
     * @type {{period: number, repeats: number, unit: string, channel: string, turn: number}|null}
     */
    this.degenerate = null;
    /** Persistent scratchpad shared across `tx` ops (seeded on `--resume` when available). */
    this.txState =
      deps.txState && typeof deps.txState === 'object' && !Array.isArray(deps.txState)
        ? deps.txState
        : {};
    if (Array.isArray(deps.txHistory) && deps.txHistory.length) {
      this.txHistory = deps.txHistory.slice(-500);
      const maxSeq = this.txHistory.reduce((m, e) => Math.max(m, Number(e?.seq) || 0), 0);
      this.nextTxSeq = maxSeq + 1;
    }
    /** How many of each event was emitted, and how many went nowhere. */
    this.eventCounts = {};
    this.unretiredEvents = {};
    this.unknownEvents = {};
    this.strictEvents = Boolean(deps.cfg?.strictEvents);
  }

  /**
   * Listeners that only relay an event rather than consume it, marked with `.passive`.
   * The session bus sets this: it forwards everything to the web sidecar, and without the
   * discount it would single-handedly retire every event in the table.
   * @param {string} name
   */
  passiveListeners(name) {
    return this.listeners(name).filter((fn) => fn?.passive).length;
  }

  /** Event names that fired with nothing listening — the half-wired ones. */
  pendingEvents() {
    return Object.entries(this.unretiredEvents)
      .map(([name, count]) => ({ name, count, declared: EVENTS.includes(name) }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  /**
   * Count every event, and whether anything was listening when it fired.
   *
   * The recurring bug in this codebase has been the half-wired event: emitted, documented,
   * consumed by nobody, and silent because an emit with no listeners is not an error. An
   * unknown name is tracked separately because a typo'd emit fails the same silent way.
   */
  emit(name, ...args) {
    this.eventCounts[name] = (this.eventCounts[name] || 0) + 1;
    if (!EVENTS.includes(name)) {
      this.unknownEvents[name] = (this.unknownEvents[name] || 0) + 1;
    }

    // The session bus subscribes to every forwarded event so the web sidecar can see
    // them, which would otherwise retire all of them and leave this diagnostic blind to
    // the thing it exists to catch: an event no *view* consumes. Passive listeners mark
    // themselves, and an event they are alone in hearing still counts as unretired.
    if (this.listenerCount(name) - this.passiveListeners(name) === 0) {
      const first = !this.unretiredEvents[name];
      this.unretiredEvents[name] = (this.unretiredEvents[name] || 0) + 1;
      if (first) {
        // Once per name, not per emission: a pending 'text' would otherwise write a line
        // per token. The transcript is the durable record — grep it across sessions.
        this.log?.event?.('unretired-emit', { name, declared: EVENTS.includes(name) });
        if (this.strictEvents) {
          // Opt-in development aid. Thrown from inside run()'s try, so it surfaces as a
          // normal error rather than taking the process down.
          throw new Error(
            `event "${name}" was emitted with no listener (DAVAI_STRICT_EVENTS is on)`,
          );
        }
      }
    }
    return super.emit(name, ...args);
  }

  /** Emitted-vs-retired, for /events. Declared events that never fired are included. */
  eventSummary() {
    const names = [...new Set([...EVENTS, ...Object.keys(this.eventCounts)])];
    return names
      .map((name) => ({
        name,
        emitted: this.eventCounts[name] || 0,
        unretired: this.unretiredEvents[name] || 0,
        declared: EVENTS.includes(name),
      }))
      .sort((a, b) => b.emitted - a.emitted || a.name.localeCompare(b.name));
  }

  cancel() {
    this.preemptReason = null;
    this.streamController?.abort();
    this.controller?.abort();
  }

  /**
   * Immediately cut `<think>` deliberation and transition to acting/answering (`Ctrl+F`,
   * middle-click, `/act`, or live `thinkBudget` wheel-down cap).
   *
   * On a Baffle Modal E2EE bridge (`this.onBridgeControl`), cuts `<think>` inside the
   * SAME turn via KV-cached `prefill_thinking` (~40ms TTFT). On cloud providers, aborts
   * the in-flight stream via `this.streamController` and immediately re-fires at minimal
   * reasoning effort without cancelling the run.
   */
  actNow(steerText = '') {
    if (!this.busy) return { ok: false, mode: 'idle' };
    const cleanSteer = String(steerText || '').trim();
    if (this.inThinkingPhase && typeof this.onBridgeControl === 'function') {
      const bridgeRes = this.onBridgeControl({ action: 'act_now', steerNote: cleanSteer });
      if (bridgeRes?.handledInStream) {
        if (cleanSteer) {
          this.log?.event?.('steer', { text: cleanSteer, inStream: true });
        }
        return { ok: true, mode: 'in-stream-kv' };
      }
      if (bridgeRes?.asyncHttp && bridgeRes.verifyPromise) {
        const targetReqAc = this.streamController;
        bridgeRes.verifyPromise.then((resolved) => {
          if (resolved?.handledInStream) {
            if (cleanSteer) this.log?.event?.('steer', { text: cleanSteer, inStream: true });
            return;
          }
          // Non-Baffle loopback server (Ollama, vLLM, LM Studio, local proxy without /v1/control):
          // fall back immediately to stream preemption without losing the operator's steer.
          if (!this.busy) return;
          if (cleanSteer) {
            this.steers.push({ text: cleanSteer, segments: [] });
            this.emit('steer-queued', { text: cleanSteer, queued: this.steers.length });
          }
          if (targetReqAc && this.streamController === targetReqAc && !targetReqAc.signal.aborted) {
            this.preemptReason = cleanSteer ? 'steer' : 'act-now';
            if (this.cfg) this.cfg._skipThinkingOnce = true;
            targetReqAc.abort();
          }
        });
        return { ok: true, mode: 'in-stream-kv' };
      }
    }
    if (cleanSteer) {
      this.steers.push({ text: cleanSteer, segments: [] });
      this.emit('steer-queued', { text: cleanSteer, queued: this.steers.length });
    }
    const activeStream = this.streamController;
    this.preemptReason = cleanSteer ? 'steer' : 'act-now';
    if (this.cfg) this.cfg._skipThinkingOnce = true;
    activeStream?.abort();
    return { ok: true, mode: activeStream ? 'preempt-turn' : 'next-turn' };
  }

  /**
   * Nudge the model toward concrete progress (`da_ops` or a direct conclusion).
   *
   * - During thinking/deliberation (or with `opts.preempt`): cuts deliberation via `actNow`
   *   so the model acts immediately.
   * - During visible text/`da_ops` streaming: queues a step-boundary steer so any in-flight
   *   batch finishes cleanly before applying the nudge.
   * - When idle: returns `{ ok: false, mode: 'idle', prompt }` so the caller can dispatch
   *   a continuation run.
   *
   * @param {string} [note]
   * @param {{preempt?: boolean}} [opts]
   */
  nudge(note = '', opts = {}) {
    const clean = String(note || '').trim();
    const fallbackPrompt =
      this.prompts?.nudge ||
      'Continue from where you left off: emit a da_ops block to make progress, or state plainly that the work is complete.';
    const effective = clean || fallbackPrompt;
    if (!this.busy) {
      return { ok: false, mode: 'idle', prompt: effective };
    }
    if (opts?.preempt || this.inThinkingPhase) {
      const res = this.actNow(
        clean ||
          'Stop deliberating and take the next concrete step now: emit your da_ops batch or concise answer.',
      );
      return { ...res, nudged: true };
    }
    this.steer(effective, [], { preempt: false });
    return { ok: true, mode: 'queued-step', nudged: true };
  }

  /**
   * Queue or immediately preempt with a correction from the operator while a run is in flight.
   *
   * - If the model is still in `<think>` (0 visible output/ops yet, and no paste attachments
   *   need ordering after an assistant turn), OR if the operator prefixes `!<text>` / passes
   *   `opts.preempt === true`, preempts immediately (`actNow` on KV cache or `streamController`
   *   abort) so there is zero waiting for an obsolete turn to finish!
   * - Otherwise (visible `da_ops`/prose already streaming without `!`), queues for the step boundary.
   *
   * @param {string} text
   * @param {object[]} [segments]  paste/media segments to add right before the steer
   * @param {{preempt?: boolean}} [opts]
   * @returns {boolean} true if it was accepted
   */
  steer(text, segments = [], opts = {}) {
    const rawTrimmed = String(text || '').trim();
    const bangPreempt = rawTrimmed.startsWith('!') && rawTrimmed.length > 1;
    const trimmed = bangPreempt ? rawTrimmed.slice(1).trim() : rawTrimmed;
    if ((!trimmed && !segments.length) || !this.busy) return false;

    const wantPreempt = Boolean(opts?.preempt || bangPreempt || (this.inThinkingPhase && !segments.length));
    if (wantPreempt && trimmed && !segments.length) {
      this.actNow(trimmed);
      return true;
    }

    this.steers.push({ text: trimmed, segments });
    this.emit('steer-queued', { text: trimmed, queued: this.steers.length });
    if (wantPreempt) {
      this.preemptReason = 'steer';
      if (this.cfg) this.cfg._skipThinkingOnce = true;
      this.streamController?.abort();
    }
    return true;
  }

  /**
   * Run an operator `tx` REPL snippet immediately when idle, or queue it for atomic
   * application at the next turn/step boundary when a model turn is in flight.
   *
   * Merging operator interactions at the step boundary ensures neither `txState` nor the
   * working tree changes underneath an active `executeBatch` or mid-stream turn, and the
   * resulting context segment lands cleanly right before the model's next request.
   *
   * @param {string} code
   * @param {{description?: string}} [opts]
   */
  runOperatorTx(code, opts = {}) {
    const src = String(code || '').trim();
    if (!src) throw new Error('empty tx snippet');
    if (this.busy) {
      this.pendingTx.push({ code: src, description: opts.description, ts: Date.now() });
      this.emit('tx-queued', { code: src, queued: this.pendingTx.length });
      return { queued: true, position: this.pendingTx.length };
    }
    const entry = this.#execSingleOperatorTx({ code: src, description: opts.description });
    this.emit('tx-applied', { applied: 1, entries: [entry], immediate: true });
    return { queued: false, entry };
  }

  /**
   * Snapshot of the shared `tx` REPL transcript and live `state` keys/values.
   */
  txSnapshot() {
    const statePreview = {};
    for (const [k, v] of Object.entries(this.txState || {})) {
      let s;
      try {
        s = typeof v === 'string' ? v : JSON.stringify(v);
      } catch {
        s = String(v);
      }
      if (s === undefined) s = String(v);
      statePreview[k] = s.length > 400 ? `${s.slice(0, 400)}… (${s.length} chars)` : s;
    }
    return {
      codeMode: Boolean(this.cfg?.codeMode),
      queued: this.pendingTx.map((p, i) => ({
        position: i + 1,
        code: p.code,
        description: p.description || null,
        ts: p.ts,
      })),
      stateKeys: Object.keys(this.txState || {}),
      statePreview,
      entries: this.txHistory.slice(-200),
    };
  }

  #recordTxEntry(spec) {
    const entry = {
      seq: this.nextTxSeq++,
      ts: Date.now(),
      ...spec,
    };
    this.txHistory.push(entry);
    if (this.txHistory.length > 500) this.txHistory.shift();
    return entry;
  }

  #execSingleOperatorTx({ code, description }) {
    const started = Date.now();
    try {
      const { result } = opTx(
        { op: 'tx', code, description, allowImplicitReturn: true },
        {
          sandbox: this.sandbox,
          journal: this.journal,
          txState: this.txState,
        },
      );
      const durationMs = Date.now() - started;
      const entry = this.#recordTxEntry({
        origin: 'operator',
        code,
        description: description || null,
        ok: true,
        durationMs,
        opsCount: result.opsCount,
        changes: result.changes || [],
        logs: result.logs || [],
        output: result.output,
        note: result.note || null,
      });

      const summaryLines = [
        `The operator ran a \`tx\` script in the shared Code Mode REPL:`,
        '```js',
        code,
        '```',
        `Result: ${result.changes.length} file(s) changed (${result.opsCount} fs ops, ${durationMs}ms)` +
          (result.note ? ` [${result.note}]` : ''),
      ];
      for (const c of result.changes) {
        summaryLines.push(`  ${c.path} ${c.action} (${c.delta >= 0 ? '+' : ''}${c.delta} lines)`);
      }
      if (result.logs?.length) summaryLines.push(`logs:\n${result.logs.join('\n')}`);
      if (result.output !== undefined) summaryLines.push(`return:\n${result.output}`);

      const ledgerText = summaryLines.join('\n');
      this.ledger.add({
        type: 'op-result',
        label: `tx (operator): ${firstLine(description || code)}`,
        role: 'user',
        text: ledgerText,
      });
      this.log?.event?.('operator-tx', {
        code,
        ...(description ? { description } : {}),
        ok: true,
        durationMs,
        opsCount: result.opsCount,
        changes: result.changes,
        logs: result.logs,
        output: result.output,
        ...(result.note ? { note: result.note } : {}),
        text: ledgerText,
      });
      this.log?.saveTxState?.(this.txState);
      this.stats.ops += 1;
      this.log?.addOps?.(1);
      return entry;
    } catch (err) {
      const durationMs = Date.now() - started;
      const message = err?.message || String(err);
      const entry = this.#recordTxEntry({
        origin: 'operator',
        code,
        description: description || null,
        ok: false,
        durationMs,
        error: message,
      });
      const ledgerText = [
        `The operator ran a \`tx\` script in the shared Code Mode REPL, and it threw (no changes written):`,
        '```js',
        code,
        '```',
        `Error: ${message}`,
      ].join('\n');
      this.ledger.add({
        type: 'op-result',
        label: `tx (operator, failed): ${firstLine(description || code)}`,
        role: 'user',
        text: ledgerText,
      });
      this.log?.event?.('operator-tx', {
        code,
        ok: false,
        error: message,
        text: ledgerText,
      });
      return entry;
    }
  }

  /** Drain queued operator `tx` interactions atomically at a step boundary. */
  #applyPendingTx() {
    if (!this.pendingTx.length) return 0;
    const batch = this.pendingTx.splice(0, this.pendingTx.length);
    const entries = [];
    for (const item of batch) {
      entries.push(this.#execSingleOperatorTx(item));
    }
    this.emit('tx-applied', { applied: entries.length, entries, immediate: false });
    return entries.length;
  }

  /**
   * Rebuild the system prompt if a view queued one.
   *
   * `onPendingPrompts` is injected rather than imported so the agent stays unaware of
   * session wiring — it is handed a function that knows how to rebuild, and reports
   * what happened. Absent, nothing is ever queued and this is free.
   */
  #applyPendingPrompts() {
    if (!this.onPendingPrompts) return;
    const result = this.onPendingPrompts();
    if (!result) return;
    if (result.applied) {
      this.emit('prompts-applied', result);
      this.log?.event?.('prompts-applied', result);
    } else {
      this.emit('warning', { message: `prompt rebuild skipped: ${result.reason}` });
    }
  }

  /** Move any queued steers into context. @returns {number} how many were applied */
  #applySteers() {
    if (!this.steers.length) return 0;
    const pending = this.steers.splice(0, this.steers.length);
    const texts = [];
    for (const item of pending) {
      const { text, segments = [] } = typeof item === 'string' ? { text: item } : item;
      for (const seg of segments) {
        const { _sourcePath, ...spec } = seg;
        this.ledger.add(spec);
        this.#logSteerAttachment(spec, _sourcePath);
      }
      const body = text || '[attached]';
      texts.push(body);
      this.ledger.add({
        type: 'user',
        label: `steer: ${firstLine(body)}`,
        role: 'user',
        text: steerPrompt(body, this.prompts),
      });
      this.log.event('steer', { text: body });
    }
    this.emit('steered', { applied: pending.length, texts });
    return pending.length;
  }

  #logSteerAttachment(spec, sourcePath) {
    if (!this.log?.event) return;
    if (spec.image) {
      this.log.event('attachment', {
        kind: 'image',
        label: spec.label,
        name: spec.image.name,
        ...(sourcePath ? { path: sourcePath } : {}),
        mediaType: spec.image.mediaType,
        bytes: spec.image.bytes,
        tokens: spec.image.tokens,
      });
    } else if (spec.video) {
      if (spec.video.uri) {
        this.log.event('attachment', {
          kind: 'youtube',
          label: spec.label,
          uri: spec.video.uri,
          minutes: spec.video.minutes,
          assumed: spec.video.assumed,
          tokens: spec.video.tokens,
        });
      } else {
        this.log.event('attachment', {
          kind: 'video',
          label: spec.label,
          name: spec.video.name,
          ...(sourcePath ? { path: sourcePath } : {}),
          mediaType: spec.video.mediaType,
          bytes: spec.video.bytes,
          tokens: spec.video.tokens,
        });
      }
    } else if (spec.text != null) {
      this.log.event('paste', { label: spec.label, text: spec.text });
    }
  }

  /**
   * Run one operator request to completion.
   * @param {string} input
   */
  async run(input) {
    if (this.busy) throw new Error('agent is already running');
    this.busy = true;
    this.degenerate = null;
    this.controller = new AbortController();
    this.log?.flight?.mark('run:start', {
      promptChars: (input || '').length,
      contextTokens: this.ledger?.tokens ?? null,
    });

    try {
      if (input) {
        this.ledger.add({ type: 'user', label: firstLine(input), role: 'user', text: input });
        this.log.event('user', { text: input });
      }

      let repairs = 0;
      let nudges = 0;
      let nudgedAt = -1;
      let empties = 0;
      let streamNudges = 0;
      let lastFailedShellCmd = '';
      let repeatedFailedShellCount = 0;
      let duplicateReadBlocks = 0;
      let consecutiveReadOnlyTurns = 0;
      const seenReadSlices = new Set();
      /**
       * Rejected/rolled-back or parse-failed turn pairs waiting for a clean recovery
       * step before their multi-kilobyte payloads are compressed into 1-line stubs.
       * Kept verbatim for the immediate retry turn so the model can see what failed,
       * then collapsed once a subsequent turn succeeds or concludes.
       * @type {Array<{assistantId: number, resultId: number, prose: string, summary: string, label: string}>}
       */
      const pendingFailedTurns = [];

      for (let step = 0; step < MAX_STEPS; step++) {
        if (this.controller.signal.aborted) {
          this.emit('cancelled');
          return;
        }

        // Before the request, so operator `tx` REPL interactions and steers typed during
        // the last turn land atomically at this boundary and shape the next request.
        this.#applyPendingTx();
        this.#applySteers();

        // Same boundary, same reason: nothing is in flight and the next request has not
        // been built. A prompt edited in a view is written to disk immediately but only
        // becomes *this session's* prompt here, because the system prompt is the cached
        // prefix and must be byte-stable across a request.
        this.#applyPendingPrompts();

        if (this.#overBudget()) return;

        if (this.ledger.shouldCompact) await this.#compact();

        const turn = await this.#streamTurn();
        if (this.cfg?._skipThinkingOnce && !turn.preempted) {
          delete this.cfg._skipThinkingOnce;
        }
        if (turn.preempted) {
          const pReason = turn.preemptReason;
          const partialText = (turn.text || '').trim();
          if (pReason === 'act-now' && !this.steers.length) {
            if (partialText) {
              this.ledger.add({
                type: 'assistant',
                label: 'preempted turn',
                role: 'assistant',
                text: `${partialText}\n\n[interrupted mid-stream by operator — act now]`,
              });
              this.ledger.add({
                type: 'op-result',
                label: 'act now',
                role: 'user',
                text: '[Operator pressed Act Now to cut the stream — skip preamble and emit your da_ops batch or concise conclusion immediately.]',
              });
            } else {
              const thoughtNote = turn.thinking
                ? `[Operator pressed Act Now after ${turn.thinking.length.toLocaleString()} chars of reasoning — skip further deliberation and emit your da_ops batch or direct answer immediately.]`
                : '[Operator pressed Act Now — emit your da_ops batch or direct answer immediately.]';
              this.ledger.add({
                type: 'assistant',
                label: 'interrupted thinking',
                role: 'assistant',
                text: '(thinking interrupted by operator)',
              });
              this.ledger.add({ type: 'op-result', label: 'act now', role: 'user', text: thoughtNote });
            }
          } else if (partialText) {
            this.ledger.add({
              type: 'assistant',
              label: 'preempted turn',
              role: 'assistant',
              text: `${partialText}\n\n[interrupted mid-stream by operator steer]`,
            });
          }
          continue;
        }
        if (turn.cancelled) {
          // An abort the guard caused, not one the operator asked for. Reported as an
          // error because nothing ran and the turn's output is garbage, and named so the
          // operator does not read it as a cancellation they do not remember making.
          if (this.degenerate) {
            const d = this.degenerate;
            this.log.event('repetition-stop', d);
            this.emit('error', {
              message:
                `The model's output collapsed into a repeating ${d.period}-character cycle ` +
                `(${d.channel}, ~${d.repeats} repeats) and the turn was stopped before it ` +
                `spent the rest of its output budget. Nothing was executed — ` +
                `see /stream ${d.turn} for what it produced.`,
            });
            return;
          }
          this.emit('cancelled');
          return;
        }

        if (turn.stalledError) {
          const err = turn.stalledError;
          if (streamNudges++ >= MAX_STREAM_NUDGES) throw err;
          this.stats.nudges++;
          const partialProse = extract(turn.text || '').prose || '';
          const stubText = `${turn.text}\n\n[stream cut off before completion]`;
          const assistantSeg = this.ledger.add({
            type: 'assistant',
            label: firstLine(partialProse || turn.text) || 'interrupted turn',
            role: 'assistant',
            text: stubText,
            ...(turn.thinking ? { thinking: turn.thinking } : {}),
          });
          this.emit('warning', {
            message: `${err.message} — nudging the model to continue (1/${MAX_STREAM_NUDGES})`,
          });
          this.emit('nudge', {
            attempt: streamNudges,
            prose: partialProse,
            reason: 'stream-stalled',
          });
          const nudgeText = streamStallPrompt(err.message);
          this.log.event('stream-stall-nudge', {
            turn: this.stats.turns,
            attempt: streamNudges,
            message: err.message,
            text: turn.text,
          });
          const nudgeSeg = this.ledger.add({
            type: 'op-result',
            label: 'stream stalled (nudge)',
            role: 'user',
            text: nudgeText,
          });
          pendingFailedTurns.push({
            assistantId: assistantSeg.id,
            resultId: nudgeSeg.id,
            prose: partialProse,
            summary: `stream interrupted (${firstLine(err.message)})`,
            label: 'stream stalled (compressed)',
          });
          continue;
        }
        streamNudges = 0;

        // An empty assistant turn (typically max_tokens spent entirely on thinking) must
        // never reach the ledger. Anthropic rejects an empty text block with a 400, and
        // that one bad segment then failed every later request in the session. Store a
        // placeholder instead, and tell the model what happened so it can change course.
        // A turn whose only output is a native tool call is not empty: the call may be
        // the whole batch, with no text around it.
        if (!(turn.text || '').trim() && !turn.toolCalls?.length) {
          const reason = turn.stop?.reason || 'unknown';
          // The turn produced nothing usable, but it was not necessarily idle: a model
          // that spends its whole budget reasoning (Mistral, routinely) streams tens of
          // thousands of characters and then stops. That output is the only evidence of
          // what it was trying to do, so say how much there was and where to read it.
          const thought = (turn.thinking || '').length;
          this.log.event('empty-turn', {
            reason,
            inARow: empties + 1,
            turn: this.stats.turns,
            thinkingChars: thought,
          });
          if (empties++ >= MAX_EMPTY) {
            this.emit('error', {
              message:
                `The model returned ${empties} empty turns in a row (stop: ${reason}). Stopping. ` +
                (reason === 'max_tokens'
                  ? 'Raise DAVAI_MAX_TOKENS or ask for a smaller step.'
                  : 'Try a narrower request.') +
                thinkingNote(thought, this.stats.turns),
            });
            return;
          }
          this.emit('warning', {
            message:
              `empty turn from the model (stop: ${reason}) — told it why and asked for a smaller step` +
              thinkingNote(thought, this.stats.turns),
          });
          this.ledger.add({ type: 'assistant', label: 'empty turn', role: 'assistant', text: '(no output)' });
          this.ledger.add({
            type: 'op-result',
            label: 'empty turn',
            role: 'user',
            text: emptyTurnPrompt(reason, this.cfg.maxTokens, thought),
          });
          continue;
        }
        empties = 0;

        const fenced = extract(turn.text);
        const { artifacts, prose } = fenced;
        // Native tool calls are read as da_ops only when the reply has no fenced block
        // of its own: the fenced block is the protocol, and wins.
        const native = this.#resolveNative(turn, fenced);
        const ops = fenced.ops || native.ops;
        const parseError = fenced.parseError || native.parseError;

        for (const block of artifacts) {
          const item = this.artifacts.add(block);
          this.emit('artifact', item);
          this.log.event('artifact', { n: item.n, lang: item.lang, lines: item.lines });
        }

        // The assistant turn goes into context verbatim: the model needs to see its
        // own ops to reason about the results that follow. A batch that arrived as a
        // native call is not in the text, so its fenced equivalent is appended: the
        // model then sees both the request its results answer and the form to use.
        // Reasoning is attached to the segment for Chat Completions backends (e.g.
        // Nebius serving Beam via OpenRouter) that require `reasoning_content` on
        // prior assistant turns and reject requests that drop it.
        const assistantSeg = this.ledger.add({
          type: 'assistant',
          label:
            firstLine(prose || turn.text) || (native.block ? 'native da_ops call' : 'assistant turn'),
          role: 'assistant',
          text: assistantText(turn.text, native),
          ...(turn.thinking ? { thinking: turn.thinking } : {}),
        });

        if (parseError) {
          this.stats.malformed++;
          this.log.event('parse-error', { error: parseError, repairs });
          if (repairs++ >= MAX_REPAIRS) {
            this.emit('error', {
              message: `The model produced an unparseable da_ops block ${repairs} times. Giving up on this request.`,
              detail: parseError,
            });
            return;
          }
          this.emit('repair', { error: parseError, attempt: repairs });
          const repairSeg = this.ledger.add({
            type: 'op-result',
            label: 'parse error',
            role: 'user',
            text: repairPrompt(parseError, this.prompts),
          });
          pendingFailedTurns.push({
            assistantId: assistantSeg.id,
            resultId: repairSeg.id,
            prose: prose || '',
            summary: `malformed da_ops (${firstLine(parseError)})`,
            label: 'parse error (compressed)',
          });
          continue;
        }

        // An unclosed fence around a complete envelope is a provider-side leak, not a
        // truncated response — Beam emits a stray `</rfl:parameter>` and eats the
        // closing fence with it. The batch parsed, so it runs; saying so keeps the
        // transcript honest about what davai papered over.
        if (fenced.recovered && ops) {
          this.emit('warning', {
            message: `da_ops block had ${fenced.recovered} — it parsed cleanly, so it was run anyway`,
          });
          this.log.event('parse-recovered', { reason: fenced.recovered });
        }

        repairs = 0;

        if (!ops) {
          // No ops: either the work is done, or the model announced an intention and
          // ended the turn without acting on it. The second case is a stall — some
          // models expect a tool-call round trip and stop after saying what they mean
          // to do — and treating it as a conclusion silently drops the request.
          // A steer that lands as the model is wrapping up should keep the loop alive;
          // otherwise the correction would be answered only on the next request.
          // A native call davai could not map is the model trying to act through an
          // interface it does not have. Taking the prose as a conclusion would drop the
          // request, as it did on Mistral's first orata turns, so it is answered like a
          // stall, with a reminder that names the call.
          const strayCalls = native.unusable;
          if (!strayCalls.length && !stalled(prose)) {
            // Reached a conclusion immediately after a nudge: the previous turn was a
            // conclusion too, and stalled() misread it.
            // The >= 0 guard matters: on step 0 the -1 sentinel would equal step - 1.
            if (nudgedAt >= 0 && nudgedAt === step - 1) {
              this.stats.nudgesWasted++;
              this.log.event('nudge-wasted', { prose: firstLine(prose) });
            }
            if (this.steers.length || this.pendingTx.length) continue;
            this.#compressSupersededFailures(pendingFailedTurns);
            this.emit('done', { prose });
            return;
          }
          // If the operator sent a steer or queued a `tx` interaction while this turn was
          // streaming, apply it on the next iteration instead of burning a nudge or dropping it.
          if (this.steers.length || this.pendingTx.length) {
            nudges = 0;
            continue;
          }
          if (nudges++ < MAX_NUDGES) {
            this.stats.nudges++;
            nudgedAt = step;
            this.emit('nudge', { attempt: nudges, prose, nativeCalls: strayCalls });
            this.ledger.add({
              type: 'op-result',
              label: strayCalls.length ? 'native call ignored' : 'nudge',
              role: 'user',
              text: strayCalls.length ? nativeCallPrompt(strayCalls) : this.prompts.nudge,
            });
            continue;
          }
          // Reminding it is not working. Stop rather than spend the rest of MAX_STEPS
          // watching it promise.
          this.emit('warning', {
            message: `The model said it would act but emitted no ops after ${MAX_NUDGES} reminders. Stopping.`,
          });
          this.emit('done', { prose });
          return;
        }

        // Circuit breaker before human approval: if the model re-submits the exact same
        // `shell` command that just failed on the previous step (e.g. `2>/dev/null | tail -5`
        // exiting 255 on Windows cmd.exe), reject it immediately instead of nagging the
        // operator to re-approve a broken command in an infinite loop!
        const normPreview = normalizeBatch(ops);
        const repeatedShell =
          !normPreview.errors.length &&
          lastFailedShellCmd &&
          normPreview.ops.find((o) => o.op === 'shell' && o.cmd.trim() === lastFailedShellCmd);
        if (repeatedShell) {
          repeatedFailedShellCount++;
          if (repeatedFailedShellCount >= 2) {
            this.emit('error', {
              message:
                `Stopped repeated failing shell command loop (${JSON.stringify(lastFailedShellCmd.slice(0, 80))}).`,
            });
            return;
          }
          const winHint =
            process.platform === 'win32' && /\/dev\/null|\|\s*(?:tail|head)\b/.test(lastFailedShellCmd)
              ? ' On Windows cmd.exe, `/dev/null` ("The system cannot find the path specified", exit 255) and Unix `tail`/`head` do not exist — use dedicated `read`/`grep`/`list`/`tx` ops or plain `git diff --stat` without `2>/dev/null | tail`.'
              : '';
          const blockMsg =
            `BATCH REJECTED — shell command ${JSON.stringify(lastFailedShellCmd)} already failed on the previous step and was blocked before approval.${winHint} Do NOT re-run the identical command; fix the command, use file/tx ops, or state your conclusion from what you already read.`;
          this.emit('warning', {
            message: `blocked repeated failing shell command (${lastFailedShellCmd.slice(0, 60)})`,
          });
          const blockSeg = this.ledger.add({
            type: 'op-result',
            label: 'repeated failed shell blocked',
            role: 'user',
            text: opsResultPrompt(`\`\`\`da_results\n${blockMsg}\n\`\`\``, this.prompts),
          });
          pendingFailedTurns.push({
            assistantId: assistantSeg.id,
            resultId: blockSeg.id,
            prose: prose || '',
            summary: `repeated failing shell command blocked (${firstLine(lastFailedShellCmd)})`,
            label: 'repeated shell (compressed)',
          });
          continue;
        }

        // Guard against compulsive duplicate-read loops (e.g. re-reading the exact same
        // file slices 3 turns in a row until context bloats to 130k+ tokens and collapses!):
        const allPureReads =
          !normPreview.errors.length &&
          normPreview.ops.length > 0 &&
          normPreview.ops.every((o) => o.op === 'read');
        const readKeys = allPureReads
          ? normPreview.ops.map((o) => {
              let normPath = o.path;
              try {
                normPath = this.sandbox.rel(this.sandbox.resolveForRead(o.path));
              } catch {
                /* let executeBatch report missing path */
              }
              return `${normPath}:${o.lines ? `${o.lines[0]}-${o.lines[1]}` : 'ALL'}`;
            })
          : [];
        const allReadsAlreadySeen =
          allPureReads &&
          readKeys.every((rk) => {
            const colon = rk.lastIndexOf(':');
            const base = rk.slice(0, colon);
            return seenReadSlices.has(rk) || seenReadSlices.has(`${base}:ALL`);
          });

        if (allReadsAlreadySeen) {
          duplicateReadBlocks++;
          if (duplicateReadBlocks >= 3) {
            if (this.#overBudget()) return;
            this.emit('error', {
              message:
                'Stopped duplicate read loop — the model repeatedly requested file slices already in context without progressing.',
            });
            return;
          }
          const dupPaths = [...new Set(normPreview.ops.map((o) => o.path))].slice(0, 5).join(', ');
          this.emit('warning', {
            message: `skipped duplicate read batch (${dupPaths} already in context)`,
          });
          const skipBlock =
            '```da_results\n' +
            `[DUPLICATE_READS_SKIPPED] Every file slice in this batch (${dupPaths}) is ALREADY verbatim in your conversation context above.\n` +
            'Do NOT re-read files you have already read. Synthesize your answer in plain prose now (or emit the next non-duplicate edit/action).\n' +
            '```';
          const skipSeg = this.ledger.add({
            type: 'op-result',
            label: 'duplicate reads skipped',
            role: 'user',
            text: opsResultPrompt(skipBlock, this.prompts),
          });
          pendingFailedTurns.push({
            assistantId: assistantSeg.id,
            resultId: skipSeg.id,
            prose: prose || '',
            summary: `duplicate read batch skipped (${dupPaths})`,
            label: 'duplicate reads (compressed)',
          });
          continue;
        }
        duplicateReadBlocks = 0;

        const isReadOnlyBatch =
          !normPreview.errors.length &&
          normPreview.ops.length > 0 &&
          normPreview.ops.every((o) => o.op === 'read' || o.op === 'list' || o.op === 'grep' || o.op === 'glob');
        if (isReadOnlyBatch) {
          consecutiveReadOnlyTurns++;
        } else if (!normPreview.errors.length) {
          consecutiveReadOnlyTurns = 0;
          seenReadSlices.clear();
        }
        const convergeNote =
          consecutiveReadOnlyTurns >= 14
            ? `[CONVERGENCE_REQUIRED] You have run ${consecutiveReadOnlyTurns} consecutive read-only turns. Stop reading and deliver your synthesis/answer now unless an edit was explicitly requested.`
            : '';
        const combinedNote = [native.ops ? salvageNote(native.unusable) : '', convergeNote]
          .filter(Boolean)
          .join('\n\n');

        const execOut = await this.#executeOps(ops, combinedNote);
        if (execOut.status === 'ok' && !normPreview.errors.length) {
          for (const o of normPreview.ops) {
            if (o.op !== 'read') continue;
            try {
              const normPath = this.sandbox.rel(this.sandbox.resolveForRead(o.path));
              seenReadSlices.add(`${normPath}:${o.lines ? `${o.lines[0]}-${o.lines[1]}` : 'ALL'}`);
            } catch {
              /* ignore */
            }
          }
        }
        if (execOut.failedShellCmd) {
          if (execOut.failedShellCmd !== lastFailedShellCmd) {
            lastFailedShellCmd = execOut.failedShellCmd;
            repeatedFailedShellCount = 0;
          }
        } else if (execOut.status === 'ok') {
          lastFailedShellCmd = '';
          repeatedFailedShellCount = 0;
        }
        if (execOut.status === 'cancelled') {
          this.emit('cancelled');
          return;
        }
        if (execOut.zeroEffectFailure) {
          pendingFailedTurns.push({
            assistantId: assistantSeg.id,
            resultId: execOut.resultId,
            prose: prose || '',
            summary: execOut.failureSummary,
            label: `${execOut.status} (compressed)`,
          });
        } else {
          // A batch succeeded (or partially committed before a shell stop/denial): any
          // earlier zero-effect rejected/malformed attempts have done their job steering
          // the model back to reality and can now shrink to 1-line factual stubs.
          this.#compressSupersededFailures(pendingFailedTurns);
        }
        nudgedAt = -1;
        nudges = 0; // real progress: the next stall gets a fresh budget
      }

      this.emit('error', {
        message: `Stopped after ${MAX_STEPS} steps without a conclusion. The model may be looping.`,
      });
    } catch (err) {
      if (err?.cancelled) this.emit('cancelled');
      // A ProviderError's `detail` is the unwrapped response body; a stack is only
      // informative for a bug on this side. Prefer the former where it exists.
      else this.emit('error', { message: err.message, detail: err.detail || err.stack });
      this.log.event('error', {
        message: err.message,
        ...(err?.status ? { status: err.status } : {}),
        ...(err?.detail ? { detail: err.detail } : {}),
      });
    } finally {
      // Drain any operator `tx` snippets queued just before cancellation/exit so an
      // operator interaction never stays orphaned in `pendingTx` once the turn ends.
      this.#applyPendingTx();
      this.busy = false;
      this.controller = null;
      this.log?.flight?.mark('idle', { turns: this.stats.turns, ops: this.stats.ops });
    }
  }

  /**
   * Enforce DAVAI_MAX_COST at each step boundary: the request in flight is already paid
   * for, so stopping before the next one is the earliest useful point. Warns once at
   * 80%. On a model with no seed pricing the cap runs against FALLBACK_PRICE, and the
   * messages say the figure is an estimate.
   * @returns {boolean} true when the cap is reached and the run should stop
   */
  #overBudget() {
    const cap = this.cfg?.maxCost;
    if (!cap) return false;
    // Two different claims. `costEstimated` is sticky: it says the running total contains
    // dollars priced from FALLBACK_PRICE, which stays true after a switch to a priced
    // model. The message must not then claim *this* model has no pricing data.
    const est = isPriceEstimated(this.cfg.model)
      ? ' — estimated, this model has no pricing data'
      : this.stats.costEstimated
        ? ' — the total includes earlier turns priced from FALLBACK_PRICE'
        : '';
    if (this.stats.cost >= cap) {
      this.emit('error', {
        message:
          `Spend cap reached: $${this.stats.cost.toFixed(2)} of $${cap.toFixed(2)} this session${est} ` +
          `(DAVAI_MAX_COST). Raise it and resume the session to continue.`,
      });
      this.log.event('spend-cap', {
        cost: this.stats.cost,
        cap,
        estimated: Boolean(this.stats.costEstimated),
      });
      return true;
    }
    if (!this.budgetWarned && this.stats.cost >= cap * 0.8) {
      this.budgetWarned = true;
      this.emit('warning', {
        message: `Spent $${this.stats.cost.toFixed(2)} of the $${cap.toFixed(2)} session cap${est}.`,
      });
    }
    return false;
  }

  async #streamTurn() {
    this.emit('turn-start');
    this.stats.turns++;

    const messages = this.ledger.toMessages();
    let provider = this.provider;
    let effort = this.cfg.effort;
    let attemptBase = 0;

    if (
      (this.cfg?._skipThinkingOnce || this.cfg?.thinkBudget === 0) &&
      typeof this.makeProvider === 'function' &&
      this.cfg?.model?.effort
    ) {
      effort = 'low';
      provider = this.makeProvider(this.cfg.model.id, { effort });
    }

    for (let demotion = 0; ; demotion++) {
      const turn = await this.#streamOnce(provider, messages, attemptBase);
      attemptBase += turn.attempts || 1;
      // A cancelled or preempted turn is still billed for everything that streamed before the abort.
      if (turn.preempted || turn.cancelled || turn.stalledError) {
        if (turn.usage) this.#accountUsage(turn.usage);
        if (turn.stalledError || turn.preempted) {
          this.emit('turn-end', {
            text: turn.preempted ? '' : turn.text,
            usage: turn.usage,
            ttftMs: turn.ttftMs,
            durationMs: turn.durationMs,
            effort: this.cfg?.model?.effort ? effort : null,
          });
        }
        return turn;
      }

      const { text, thinking, usage, stop, toolCalls, ttftMs, durationMs } = turn;
      // Billed whatever happens next: a demoted retry pays for both attempts.
      if (usage) this.#accountUsage(usage);

      if (stop?.reason === 'refusal') {
        this.emit('error', { message: `The model declined: ${stop.detail || 'no reason given'}` });
        return { cancelled: true, text };
      }

      // A turn that spent its whole output budget reasoning cannot hold an answer — the
      // model never began writing one. Session ed7f36618e did this twice in a row at effort
      // "high", 16,000 output tokens each, and the thinking says why: it was re-deciding a
      // fact it could not recall ("chan_pipewire was added in Asterisk 22? Let me think.")
      // rather than reading the machine it was running on. Letting the empty turn through
      // costs another full request to say "that produced nothing, try again", which tends
      // to blow up the same way. Re-asking at lower effort is the cheaper correction, and
      // it keeps the reasoning out of context, where it would only re-prime the loop.
      const nextEffort = LOWER_EFFORT[effort];
      if (
        stop?.reason === 'max_tokens' &&
        !text.trim() &&
        !toolCalls.length &&
        nextEffort &&
        demotion < MAX_EFFORT_DEMOTIONS
      ) {
        this.stats.effortDemotions++;
        this.log.event('effort-demoted', {
          turn: this.stats.turns,
          from: effort,
          to: nextEffort,
          thinkingChars: thinking.length,
          out: usage?.out ?? null,
        });
        this.emit('warning', {
          message:
            'the whole output budget went to reasoning and no answer was written' +
            (thinking.length ? ` (${thinking.length.toLocaleString()} chars)` : '') +
            ` — retrying this turn at effort ${nextEffort}`,
        });
        effort = nextEffort;
        provider = this.makeProvider(this.cfg.model.id, { effort });
        continue;
      }

      // Only the truncated-text case is warned about here. A max_tokens turn with no text
      // at all is handled in run(), which knows how many empties came before it and says
      // more; warning twice about one turn would just be noise.
      if (stop?.reason === 'max_tokens' && text.trim()) {
        this.emit('warning', {
          message:
            'Response hit max_tokens and was truncated. Raise DAVAI_MAX_TOKENS if this recurs.',
        });
      }

      // `effort` is the level this turn actually ran at, which an effort demotion may
      // have lowered since turn-start. The throughput tracker captured the pre-demotion
      // value, so it is corrected here rather than left to disagree with the session log.
      this.emit('turn-end', {
        text,
        usage,
        ttftMs,
        durationMs,
        effort: this.cfg?.model?.effort ? effort : null,
      });
      // Logged alongside `text` so `session/resume.js` can restore it for providers that
      // require `reasoning_content` on prior assistant turns.
      this.log.event('assistant', {
        text,
        ...(thinking ? { thinking } : {}),
        provider: this.cfg?.provider,
        model: this.cfg?.model?.id,
        effort: this.cfg?.model?.effort ? effort : null,
        usage,
        stop: stop?.reason,
        // Timing is logged with the turn rather than recomputed later from stream.jsonl.
        // That file coalesces deltas into runs, so the timestamp on its first line is a
        // flush boundary, not the arrival of the first token — off by up to 500ms, which
        // is the whole of a fast turn's ttft.
        ...(ttftMs != null ? { ttftMs } : {}),
        ...(durationMs != null ? { durationMs } : {}),
        ...(toolCalls.length ? { toolCalls } : {}),
        ...(demotion ? { demotions: demotion } : {}),
      });
      return { text, thinking, usage, stop, toolCalls, ttftMs, durationMs };
    }
  }

  /** Feed one request's usage to stats, the ledger calibrator and the log. */
  #accountUsage(usage) {
    const cost = costOf(this.cfg.model, usage);
    // Models with no seed pricing are costed at FALLBACK_PRICE. Flag it so every
    // display can mark the figure as an estimate.
    // Sticky on purpose: once any turn has been priced from the fallback the session
    // total is part estimate, and the displays mark the total, not the last turn. What
    // #overBudget must not do is attribute that to the model in use now.
    const estimated = isPriceEstimated(this.cfg.model);
    if (estimated) this.stats.costEstimated = true;
    this.stats.cost += cost;
    this.ledger.reconcile(billedInput(usage));
    this.log.setCalibrator?.(this.ledger.calibrator?.snapshot?.());
    this.log.addUsage(usage, cost, estimated);
    this.emit('usage', { ...usage, cost, estimated, total: this.stats.cost });
  }

  /**
   * One request, with transient-failure retries. Reports how many attempts it took, so
   * a demotion can keep stream.jsonl attempt numbers monotonic across both requests.
   */
  async #streamOnce(provider, messages, attemptBase = 0) {
    let text = '';
    let thinking = '';
    let usage = null;
    let stop = null;
    /** @type {{id?: string, name: string, args: string}[]} */
    let toolCalls = [];

    // Declared outside the loop so the attempt count survives the break and can be
    // reported to #streamTurn, which numbers a demoted retry's stream records after it.
    let attempt = 0;
    // Wall-clock timing, measured here in the harness rather than in the UI. This is the
    // number that goes into the session log, and a Pi repainting at 30fps should not be
    // the instrument of record for it.
    //
    // Both figures describe the attempt that *succeeded*, not the turn as a whole. That is
    // what the consumers need: tps is out / (duration - ttft), so folding a retry's backoff
    // into the duration would deflate the rate and report the provider as slow when the
    // delay was this side's own patience. The wait is not lost — the `retry` event and the
    // `provider-retry` transcript entry carry it per attempt.
    let ttftMs;
    let durationMs;
    // How much of the text channel the degeneracy guard has already seen, so the check
    // runs once per CHECK_EVERY characters rather than once per delta.
    const checked = { text: 0, thinking: 0 };
    for (; ; attempt++) {
      // Opened before the request: from here on, everything streamed reaches disk as it
      // arrives rather than at turn end (session/stream.js).
      this.log.stream?.begin(this.stats.turns, attemptBase + attempt);
      this.log.flight?.mark('llm:await-first-byte', {
        turn: this.stats.turns,
        attempt: attemptBase + attempt,
        provider: provider.name || this.cfg?.provider,
        model: provider.model || this.cfg?.model?.id,
        messages: messages.length,
        contextTokens: this.ledger?.tokens ?? null,
      });
      const requestAt = Date.now();
      let firstDeltaAt = null;
      // Logged per attempt, before the request: an attachment the provider rejects is
      // otherwise invisible here, since the transcript carries the substituted prompt
      // text and not the parts built from it.
      const outgoingMedia = describeParts(messages);
      if (outgoingMedia.length) {
        this.log.event('request-media', {
          attempt: attemptBase + attempt,
          provider: this.cfg?.provider,
          model: this.cfg?.model?.id,
          parts: outgoingMedia,
        });
      }
      const reqAc = new AbortController();
      const onRunAbort = () => reqAc.abort();
      if (this.controller.signal.aborted) reqAc.abort();
      else this.controller.signal.addEventListener('abort', onRunAbort, { once: true });
      this.streamController = reqAc;
      // Treat the pre-first-visible-token window (including silent server-side reasoning
      // on Grok, OpenAI Chat, and unverified OpenAI orgs) as the deliberation phase so
      // steers and Act Now preempt immediately instead of waiting for text to start.
      this.inThinkingPhase = true;
      this.preemptReason = null;

      try {
        for await (const ev of provider.send({
          system: this.ledger.system,
          messages,
          signal: reqAc.signal,
        })) {
          if (firstDeltaAt === null && (ev.t === 'text' || ev.t === 'thinking')) {
            firstDeltaAt = Date.now();
            this.log.flight?.mark('llm:streaming', {
              turn: this.stats.turns,
              attempt: attemptBase + attempt,
              channel: ev.t,
              ttftMs: firstDeltaAt - requestAt,
            });
          }
          switch (ev.t) {
            case 'text':
              this.inThinkingPhase = false;
              text += ev.delta;
              this.log.flight?.touch();
              this.log.stream?.write('text', ev.delta);
              this.emit('text', ev.delta);
              if (text.length - checked.text >= REPEAT_CHECK_EVERY) {
                checked.text = text.length;
                this.#guardRepetition('text', text);
              }
              break;
            case 'thinking':
              if (!text.length) this.inThinkingPhase = true;
              thinking += ev.delta;
              this.log.flight?.touch();
              this.log.stream?.write('thinking', ev.delta);
              this.emit('thinking', ev.delta);
              if (
                typeof this.cfg?.thinkBudget === 'number' &&
                this.cfg.thinkBudget >= 0 &&
                !text.length &&
                !this.preemptReason &&
                Math.ceil(thinking.length / 3.8) >= Math.max(1, this.cfg.thinkBudget)
              ) {
                this.actNow('');
              }
              if (thinking.length - checked.thinking >= REPEAT_CHECK_EVERY) {
                checked.thinking = thinking.length;
                this.#guardRepetition('thinking', thinking, { minPeriod: 2 });
              }
              break;
            case 'usage':
              usage = ev;
              break;
            case 'tool_calls':
              this.inThinkingPhase = false;
              toolCalls = ev.calls || [];
              break;
            case 'stop':
              stop = ev;
              break;
          }
          if (reqAc.signal.aborted && this.preemptReason && !this.controller.signal.aborted) {
            const abortErr = new Error('preempted');
            abortErr.cancelled = true;
            throw abortErr;
          }
        }
        ttftMs = firstDeltaAt === null ? null : firstDeltaAt - requestAt;
        durationMs = Date.now() - requestAt;
        this.log.flight?.mark('llm:stream-done', {
          turn: this.stats.turns,
          durationMs,
          ttftMs,
          textChars: text.length,
          thinkingChars: thinking.length,
          stop: stop?.reason ?? null,
        });
        break;
      } catch (err) {
        const wasPreempted = Boolean(this.preemptReason && !this.controller.signal.aborted);
        this.log.flight?.note('llm:stream-error', {
          turn: this.stats.turns,
          attempt: attemptBase + attempt,
          cancelled: Boolean(err?.cancelled),
          preempted: wasPreempted,
          status: err?.status ?? null,
          message: err?.message,
        });
        this.log.stream?.end({
          status: wasPreempted ? 'preempted' : err?.cancelled ? 'cancelled' : 'error',
          ...(err?.message && !wasPreempted ? { error: err.message } : {}),
        });
        if (wasPreempted) {
          const pReason = this.preemptReason;
          this.preemptReason = null;
          this.#logPartial(`preempted:${pReason}`, text, thinking);
          return {
            preempted: true,
            preemptReason: pReason,
            text,
            thinking,
            usage,
            attempts: attempt + 1,
            ttftMs: firstDeltaAt === null ? null : firstDeltaAt - requestAt,
            durationMs: Date.now() - requestAt,
          };
        }
        if (!err?.cancelled) {
          this.log.event('provider-error', {
            attempt: attemptBase + attempt,
            message: err?.message,
            ...(err?.status ? { status: err.status } : {}),
            ...(err?.retryable != null ? { retryable: err.retryable } : {}),
            ...(err?.detail ? { detail: err.detail } : {}),
            ...(err?.requestMedia ? { requestMedia: err.requestMedia } : {}),
            ...(outgoingMedia.length ? { ledgerMedia: outgoingMedia } : {}),
          });
        }
        if (!err?.cancelled && text.trim()) {
          const salvaged = extract(text);
          if (salvaged.ops && !salvaged.parseError) {
            ttftMs = firstDeltaAt === null ? null : firstDeltaAt - requestAt;
            durationMs = Date.now() - requestAt;
            stop = { reason: 'end_turn' };
            this.log.flight?.note('llm:stream-salvaged', {
              turn: this.stats.turns,
              ops: salvaged.ops.length,
              error: err?.message,
            });
            this.log.event('stream-salvaged', {
              turn: this.stats.turns,
              ops: salvaged.ops.length,
              error: err?.message,
            });
            this.emit('warning', {
              message: `stream dropped at close (${err?.message || 'network error'}), but the da_ops batch was complete — continuing`,
            });
            break;
          }
        }
        this.#logPartial(err?.cancelled ? 'cancelled' : 'error', text, thinking, err);
        if (err?.cancelled) return { cancelled: true, text, usage, attempts: attempt + 1 };
        // Retry a transient failure when no visible text was emitted yet (or when only
        // internal thinking streamed before the socket died). Once visible prose has
        // streamed, a retryable mid-stream stall/drop returns `stalledError` so `run()`
        // can nudge the model once to continue cleanly instead of aborting the whole run.
        if (err?.retryable && text) {
          ttftMs = firstDeltaAt === null ? null : firstDeltaAt - requestAt;
          durationMs = Date.now() - requestAt;
          return {
            stalledError: err,
            text,
            thinking,
            usage,
            attempts: attempt + 1,
            ttftMs,
            durationMs,
          };
        }
        if (!err?.retryable || attempt >= MAX_PROVIDER_RETRIES) throw err;
        // Already logged above; the retry streams a fresh turn.
        thinking = '';

        const waitMs = Math.min(err.retryAfterMs || RETRY_BASE_MS * 2 ** attempt, RETRY_CAP_MS);
        this.emit('retry', {
          attempt: attempt + 1,
          of: MAX_PROVIDER_RETRIES,
          waitMs,
          message: err.message,
        });
        this.log.event('provider-retry', { attempt: attempt + 1, waitMs, message: err.message });
        if (!(await this.#wait(waitMs)))
          return { cancelled: true, text, usage, attempts: attempt + 1 };
      } finally {
        this.controller.signal.removeEventListener('abort', onRunAbort);
        if (this.streamController === reqAc) this.streamController = null;
        this.inThinkingPhase = false;
      }
    }

    this.log.stream?.end({ status: 'ok', ...(stop?.reason ? { stop: stop.reason } : {}) });
    // davai offers no tools, but some models call one anyway. The raw calls ride back with
    // the turn; #streamTurn logs them and run() decides what becomes of them (native.js).
    return {
      text,
      thinking,
      usage,
      stop,
      toolCalls,
      attempts: attempt + 1,
      ttftMs,
      durationMs,
    };
  }

  /**
   * Stop a turn whose output has collapsed into a repeating cycle.
   *
   * The abort goes through cancel() so the existing teardown applies unchanged: the
   * partial text is logged, the stream record is closed as cancelled, and the ledger
   * never sees the garbage. run() reads `degenerate` to say why. Stopping the run
   * rather than retrying the turn is deliberate — a model that has started cycling has
   * usually lost the thread of the task, and the operator is the right one to decide
   * what to do about it.
   */
  #guardRepetition(channel, buf, opts) {
    if (this.degenerate) return;
    const hit = detectRepetition(buf, opts);
    if (!hit) return;
    this.degenerate = { period: hit.period, repeats: hit.repeats, channel, turn: this.stats.turns };
    this.emit('warning', {
      message:
        `output is repeating a ${hit.period}-character cycle — stopping the turn ` +
        `(${JSON.stringify(hit.unit.slice(0, 40))})`,
    });
    this.cancel();
  }

  /**
   * Record a turn that never completed. Its own event type rather than `assistant`:
   * resume replays `assistant` text into context, and a half-written turn does not
   * belong there. Without this, a cancelled turn left no trace of what the model
   * produced (session 9290eb08bb: ~100k chars of thinking, gone).
   */
  #logPartial(reason, text, thinking, err) {
    if (!text && !thinking) return;
    this.log.event('assistant-partial', {
      reason,
      text,
      ...(thinking ? { thinking } : {}),
      ...(reason === 'error' && err?.message ? { error: err.message } : {}),
    });
  }

  /**
   * Decide what becomes of the turn's native tool calls (agent/native.js) and record
   * it: each call's disposition goes to the transcript, with the fenced equivalent of
   * anything that ran, so --resume restores the request alongside its results.
   */
  #resolveNative(turn, fenced) {
    const native = resolveNativeCalls(turn.toolCalls, turn.text, {
      fenced: Boolean(fenced.ops || fenced.parseError),
    });
    if (!native.report.length) return native;
    this.stats.nativeCalls += native.report.length;
    if (native.ops) this.stats.nativeSalvaged++;
    this.log.event('native-calls', {
      stop: turn.stop?.reason,
      calls: native.report,
      ...(native.block ? { block: native.block } : {}),
    });
    this.emit('warning', { message: describeNative(native) });
    return native;
  }

  /**
   * Collapse superseded zero-effect failed turns (`parse-error`, `plan-failed`, or
   * rolled-back non-shell `apply-failed`) into compact stubs once a later turn succeeds.
   *
   * Never touches a batch where file edits were kept (`denied` or failed `shell`),
   * because disk state actually changed there and the model needs the exact record.
   * @param {Array<{assistantId: number, resultId: number, prose: string, summary: string, label: string}>} queue
   */
  #compressSupersededFailures(queue) {
    if (!queue.length) return;
    const items = queue.splice(0, queue.length);
    for (const item of items) {
      const proseHead = item.prose.trim();
      // Keep the assistant stub as a minimal valid fenced comment rather than a prose
      // `[superseded da_ops payload omitted — ...]` banner — Gemini 4 otherwise learns
      // that bracketed banner from its own prior `model` turns and starts hallucinating
      // it verbatim at the end of live turns! The user-role `resultStub` right below
      // holds the factual failure summary so nothing is lost.
      const oneLineSummary = String(item.summary || 'batch failed').replace(/\r?\n/g, ' ');
      const stubBlock =
        `\`\`\`da_ops\n` +
        `// superseded failed batch omitted (${oneLineSummary}; nothing was applied)\n` +
        `\`\`\``;
      const assistantStub = proseHead ? `${proseHead}\n\n${stubBlock}` : stubBlock;
      const resultStub = `Batch not applied (${item.summary}). Disk was unchanged; resolved in the following turn.`;
      this.ledger.replaceText(item.assistantId, {
        text: assistantStub,
        label: `superseded: ${firstLine(item.summary)}`,
      });
      this.ledger.replaceText(item.resultId, {
        text: resultStub,
        label: item.label,
      });
    }
  }

  /** @param {string} [note] prefixed to the results, e.g. for a salvaged native call */
  async #executeOps(rawOps, note = '') {
    const { ops, errors } = normalizeBatch(rawOps);

    if (errors.length) {
      // Schema errors never reach the filesystem.
      const outcome = { status: 'plan-failed', results: [], errors };
      this.emit('ops-result', { outcome, ops: [] });
      this.log.event('ops-rejected', { errors });
      const rejSeg = this.ledger.add({
        type: 'op-result',
        label: `batch rejected (${errors.length} error${errors.length > 1 ? 's' : ''})`,
        role: 'user',
        text: withNote(note, opsResultPrompt(formatResults(outcome), this.prompts)),
      });
      return {
        status: outcome.status,
        resultId: rejSeg.id,
        zeroEffectFailure: true,
        failureSummary: summarizeBatchErrors(errors),
      };
    }

    this.emit('ops-parsed', ops);
    const opSummary = ops.map((o) => o.op);
    this.log.flight?.mark('ops:execute', {
      turn: this.stats.turns,
      count: ops.length,
      ops: opSummary,
    });
    this.log.event('ops', {
      ops: ops.map((o) => ({ ...o, text: undefined, new: undefined, code: undefined, edits: undefined })),
    });

    const outcome = await executeBatch(ops, {
      sandbox: this.sandbox,
      journal: this.journal,
      shellTimeout: this.cfg.shellTimeout,
      codeMode: Boolean(this.cfg?.codeMode),
      txState: this.txState,
      setSessionName: this.setSessionName,
      signal: this.controller.signal,
      approve: (op, index, extra) => this.#requestApproval(op, index, extra),
      sudo: this.sudo,
    });

    let hadCommittedTx = false;
    for (let i = 0; i < ops.length; i++) {
      if (ops[i].op !== 'tx') continue;
      const res = outcome.results?.find((r) => r.index === i);
      const err = outcome.errors?.find((e) => e.index === i);
      if (res?.ok && res.result) {
        hadCommittedTx = true;
        const txEntry = this.#recordTxEntry({
          origin: 'agent',
          turn: this.stats.turns,
          code: ops[i].code,
          description: ops[i].description || null,
          ok: true,
          opsCount: res.result.opsCount,
          changes: res.result.changes || [],
          logs: res.result.logs || [],
          output: res.result.output,
          note: res.result.note || null,
        });
        this.log?.event?.('agent-tx', {
          turn: txEntry.turn,
          code: txEntry.code,
          ...(txEntry.description ? { description: txEntry.description } : {}),
          ok: true,
          opsCount: txEntry.opsCount,
          changes: txEntry.changes,
          ...(txEntry.logs?.length ? { logs: txEntry.logs } : {}),
          ...(txEntry.output !== undefined ? { output: txEntry.output } : {}),
          ...(txEntry.note ? { note: txEntry.note } : {}),
        });
      } else if (err || outcome.status !== 'ok') {
        const txEntry = this.#recordTxEntry({
          origin: 'agent',
          turn: this.stats.turns,
          code: ops[i].code,
          description: ops[i].description || null,
          ok: false,
          error:
            err?.message ||
            (outcome.status === 'plan-failed' ? 'batch rejected at plan time' : `batch ${outcome.status}`),
        });
        this.log?.event?.('agent-tx', {
          turn: txEntry.turn,
          code: txEntry.code,
          ...(txEntry.description ? { description: txEntry.description } : {}),
          ok: false,
          error: txEntry.error,
        });
      }
    }
    if (hadCommittedTx) this.log?.saveTxState?.(this.txState);

    this.stats.ops += ops.length;
    this.log.addOps(ops.length);
    this.emit('ops-result', { outcome, ops });

    const label =
      outcome.status === 'ok'
        ? `${ops.length} op${ops.length > 1 ? 's' : ''} ok`
        : `batch ${outcome.status}`;
    const text = withNote(note, opsResultPrompt(formatResults(outcome), this.prompts));

    // label and text are logged verbatim so --resume can rebuild this segment
    // exactly, rather than re-deriving it from per-op status.
    this.log.event('ops-result', {
      status: outcome.status,
      errors: outcome.errors,
      results: outcome.results.map((r) => ({ index: r.index, op: r.op, ok: r.ok })),
      label,
      text,
    });

    const resultSeg = this.ledger.add({
      type: 'op-result',
      label,
      role: 'user',
      text,
    });

    if (this.controller.signal.aborted) return { status: 'cancelled', resultId: resultSeg.id };
    const failedShellErr = (outcome.errors || []).find((e) => e.op === 'shell');
    const shellStopped = Boolean(failedShellErr);
    const failedShellOp = failedShellErr ? ops[failedShellErr.index] : null;
    const zeroEffectFailure =
      outcome.status === 'plan-failed' || (outcome.status === 'apply-failed' && !shellStopped);
    return {
      status: outcome.status,
      resultId: resultSeg.id,
      zeroEffectFailure,
      ...(failedShellOp?.cmd ? { failedShellCmd: failedShellOp.cmd.trim() } : {}),
      ...(zeroEffectFailure ? { failureSummary: summarizeBatchErrors(outcome.errors) } : {}),
    };
  }

  /** Sleep, unless the operator cancels first. @returns {Promise<boolean>} false if cancelled */
  #wait(ms) {
    return new Promise((resolve) => {
      const signal = this.controller.signal;
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** The UI answers this; headless mode supplies its own policy. */
  #requestApproval(op, index, extra) {
    return new Promise((resolve) => {
      const signal = this.controller?.signal;
      if (signal?.aborted) {
        resolve({ allow: false, reason: 'cancelled' });
        return;
      }
      let settled = false;
      const finish = (decision) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(decision);
      };
      const finishTracked = (decision) => {
        this.log?.flight?.mark('ops:shell-run', { index, cmd: op?.cmd });
        finish(decision);
      };
      const req = { op, index, ...extra, respond: finishTracked };
      const onAbort = () => req.respond({ allow: false, reason: 'cancelled' });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.log?.flight?.mark('approval-wait', { index, cmd: op?.cmd });
      this.emit('approval-request', req);
    });
  }

  async #compact() {
    // A manual compaction fired from a pane or a browser may already be running. Skip
    // this one silently: the threshold is re-tested at every step boundary, so the next
    // one picks it up if the manual run did not free enough. Emitting compact-start
    // before finding out would leave the status line stuck on "compacting".
    if (this.ledger.compacting) return;
    this.emit('compact-start', { tokens: this.ledger.tokens, limit: this.ledger.limit });
    this.log?.flight?.mark('compact:run', {
      tokens: this.ledger.tokens,
      limit: this.ledger.limit,
    });
    try {
      const result = await this.ledger.withCompactionLock(() =>
        compact(this.ledger, {
          cfg: this.cfg,
          makeProvider: this.makeProvider,
          signal: this.controller?.signal,
          onEvent: (e) => this.emit('warning', e),
        }),
      );
      this.emit('compact-done', result);
      this.log.event('compact', result);
    } catch (err) {
      // Lost the race between the check above and taking the lock. Not a failure.
      if (err?.code === 'LEDGER_BUSY') {
        this.emit('compact-done', { freed: 0, actions: [] });
        return;
      }
      this.emit('warning', { message: `auto-compact failed: ${err.message}` });
    }
  }
}

/**
 * Point the operator at the streamed reasoning of a turn that produced nothing else.
 * The text is on disk either way (session/stream.js); without this nobody knows to look.
 */
function thinkingNote(chars, turn) {
  if (!chars) return '';
  return ` ${chars.toLocaleString()} chars of thinking were streamed — see /stream ${turn}.`;
}

/**
 * What the model is told after a turn that produced no visible text.
 *
 * The thinking-blowout case gets different advice from the rest. "Continue from where
 * you were, keep it small" invites more reasoning, which is the one thing that cannot
 * help a model that just reasoned its budget away — and the reasoning itself is not in
 * context, so there is no "where you were" for it to resume from. What the transcripts
 * show it doing instead is re-deriving facts about the machine it is sitting on, so the
 * useful instruction is to stop deducing and go and read.
 */
function emptyTurnPrompt(reason, maxTokens, thinkingChars = 0) {
  if (reason === 'max_tokens' && thinkingChars) {
    return (
      `Your previous turn spent its entire output budget (max_tokens ${maxTokens ?? 'unknown'}) ` +
      'on reasoning and wrote no reply, so nothing was executed and none of that reasoning ' +
      'is in this conversation.\n' +
      'Do not try to reconstruct it. Send one small da_ops batch that establishes the facts ' +
      'you were missing — read the file, list the directory, run the command that settles it. ' +
      'Anything about this machine or this codebase is cheaper to look up than to deduce.'
    );
  }
  if (thinkingChars) {
    return (
      `Your previous turn ended (${reason}) after streaming internal thinking only, with zero ` +
      'visible text in the reply channel — the operator saw nothing and no `da_ops` ran.\n' +
      'Write your visible response or `da_ops` block directly in the reply text channel now.'
    );
  }
  const why =
    reason === 'max_tokens'
      ? `it hit the output limit (max_tokens ${maxTokens ?? 'unknown'}) before writing any ` +
        'text; the budget most likely went to thinking'
      : `stop reason: ${reason}`;
  return (
    `Your previous turn produced no visible output (${why}). Nothing was executed.\n` +
    'Continue from where you were, but keep this turn small: one modest da_ops batch or a ' +
    'short answer. Split large edits across several turns rather than planning them all at once.'
  );
}

/**
 * Sent after a response stream stalled or dropped mid-turn once visible text had already
 * arrived (so no `da_ops` batch in that turn ran).
 */
function streamStallPrompt(errorMessage) {
  return (
    `Your previous response stream stalled and was cut off mid-turn (${errorMessage || 'stream timeout'}). ` +
    'Nothing from that partial turn was executed.\n' +
    'Continue from where you left off: emit the complete `da_ops` block (or concise conclusion) cleanly.'
  );
}

/** The assistant text as context should hold it, given what its native calls became. */
function assistantText(text, native) {
  const cleaned =
    typeof text === 'string' && text.includes('// [aborted: repeated op]')
      ? text
          .replace(
            /(?:^|\n)[ \t]*(`{3,}|~{3,})[ \t]*(?:da_ops|bf_ops)[ \t]*\r?\n[\s\S]*?\/\/ \[aborted: repeated op\]\r?\n[ \t]*\1[ \t]*\r?\n(?:[^\n]*\r?\n)?/gi,
            '\n',
          )
          .replace(/^\n+/, '')
      : text;
  const body = (cleaned || '').trim();
  if (native.block) return body ? `${cleaned}\n\n${native.block}` : native.block;
  if (body) return cleaned;
  // Never an empty segment (Anthropic rejects one): say what the turn consisted of.
  return `(no text; native tool call: ${native.report.map((r) => r.name).join(', ')})`;
}

/** Prefix an ops-result with a note, when there is one. */
function withNote(note, text) {
  return note ? `${note}\n\n${text}` : text;
}

function firstLine(text) {
  if (!text) return '';
  const line = text.trim().split('\n')[0];
  return line.length > 70 ? line.slice(0, 67) + '…' : line;
}

/**
 * Format planner/apply error list into a compact `op[n] <op>: <reason>` summary.
 * @param {Array<{index: number, op: string, message: string}>} [errors]
 */
function summarizeBatchErrors(errors = []) {
  if (!errors.length) return 'batch failed';
  const head = errors.slice(0, 3).map((e) => {
    const clean = String(e.message || 'failed').split('\n')[0].trim();
    const short = clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
    return `op[${e.index}] ${e.op}: ${short}`;
  });
  if (errors.length > 3) head.push(`+${errors.length - 3} more`);
  return head.join('; ');
}

/**
 * A turn with prose and no ops is usually a conclusion. The exception is a turn that
 * trails off mid-thought, which the nudge catches.
 */
/**
 * Did a turn with no ops stall rather than conclude?
 *
 * The last sentence decides. A stall ends on the promise ("I'll read the config and
 * fix the timeout"), while a report of finished work ends on a fact, even when it
 * opened with "I'll explain what changed". Splitting on sentence enders is crude, but
 * the alternative — asking a second model whether the turn concluded — costs a call
 * per turn to catch a case a reminder already fixes.
 *
 * Erring either way is cheap: a false positive spends one extra turn, and a miss
 * leaves today's behaviour, where the request is silently dropped.
 */
/**
 * Spot a runaway generation: the tail of the stream is one short unit repeated.
 *
 * Cheap by construction, because it runs mid-stream. The last PROBE characters are
 * looked for one more time earlier in the window; the gap between the two occurrences
 * is the only candidate period worth testing, and one string comparison decides whether
 * the whole window really is that unit repeated. That is a `lastIndexOf` and a slice
 * compare per call, rather than a scan over every possible period.
 *
 * Exact periodicity over the full window is required on purpose. Approximate matching
 * would catch a few more cases and would also fire on legitimate repetitive output —
 * a long table, a generated list — where the cost of a false positive is a killed turn.
 *
 * @returns {{period: number, repeats: number, unit: string}|null}
 */
export function detectRepetition(text, { minPeriod = 1 } = {}) {
  if (text.length < REPEAT_WINDOW) return null;
  const tail = text.slice(-REPEAT_WINDOW);
  const probe = tail.slice(-REPEAT_PROBE);
  const at = tail.lastIndexOf(probe, tail.length - REPEAT_PROBE - 1);
  if (at < 0) return null;
  const period = tail.length - REPEAT_PROBE - at;
  if (period < minPeriod || period > REPEAT_MAX_PERIOD) return null;
  if (tail.length / period < REPEAT_MIN_REPEATS) return null;
  if (tail.slice(period) !== tail.slice(0, -period)) return null;
  return { period, repeats: Math.floor(tail.length / period), unit: tail.slice(-period) };
}

function stalled(prose) {
  const text = (prose || '').trim();
  if (!text) return true;
  const sentences = text.split(/(?<=[.!?])\s+/).filter((s) => s.trim());
  return INTENT.test(sentences.at(-1) || text);
}
