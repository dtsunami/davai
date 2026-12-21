/**
 * Session resume (req 6). `davai --resume [id]` rebuilds the ledger from a previous
 * session's transcript and `meta.json`.
 *
 * The transcript is the resume format: user turns, steers, assistant turns, pastes,
 * media attachment references, op-results, operator shell commands, context clears,
 * and compaction summaries all replay in order. File-backed images and videos reload
 * from disk when still readable (and degrade to a text note when moved/deleted or when
 * the resumed model lacks vision/video), so `transcript.jsonl` stays compact without
 * losing attachments or leaving dangling `[image: ...]` placeholders.
 *
 * `meta.json` also carries the prior session's `TokenCalibrator` ratio + sample count,
 * so the resumed ledger reports calibrated token usage immediately on turn 0.
 *
 * Resume starts a NEW session directory. The old transcript and journal are left
 * untouched, so an undo log never spans two processes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { listSessions, readTranscript, TX_STATE_FILE } from './log.js';
import { readStream } from './stream.js';
import { extract } from '../agent/parser.js';
import { DEFAULT_PROMPTS, steerPrompt } from '../agent/prompt.js';
import { estimate } from '../context/tokens.js';
import { loadImage } from '../context/images.js';
import { loadVideo, youtubeRef } from '../context/video.js';
import { splitLeakedGeminiText } from '../providers/gemini.js';

/** Fraction of the context limit a replayed conversation may occupy by default. */
const REPLAY_BUDGET = 0.5;

/**
 * Resolve a session by full id, session name (`auth-fix` or `davai-auth-fix`), unique id
 * prefix, unique session-name prefix, or (with no id) the most recent.
 * @param {string} home
 * @param {string} [id]
 * @returns {object|null} the session meta, plus `dir`
 */
export function findSession(home, id) {
  const rows = listSessions(home, 200);
  if (!rows.length) return null;
  if (!id || id === 'last') return rows[0];

  const query = String(id).trim();
  const exact = rows.find((s) => s.id === query);
  if (exact) return exact;

  const normQuery = query.replace(/^(?:davai|baffle)-/i, '').trim().toLowerCase();
  if (normQuery) {
    // `rows` is sorted newest-first, so resuming a named session across multiple hops
    // naturally picks the latest hop carrying that session name.
    const exactNamed = rows.find(
      (s) =>
        (typeof s.name === 'string' && s.name.toLowerCase() === normQuery) ||
        (typeof s.tabTitle === 'string' && s.tabTitle.toLowerCase() === query.toLowerCase()),
    );
    if (exactNamed) return exactNamed;
  }

  const prefixed = rows.filter((s) => s.id.startsWith(query));
  if (prefixed.length === 1) return prefixed[0];
  if (prefixed.length > 1) {
    throw new Error(
      `session id "${query}" is ambiguous: ${prefixed.map((s) => s.id).join(', ')}`,
    );
  }

  if (normQuery) {
    const namedPrefixed = rows.filter(
      (s) => typeof s.name === 'string' && s.name.toLowerCase().startsWith(normQuery),
    );
    const distinctNames = new Set(namedPrefixed.map((s) => s.name.toLowerCase()));
    if (distinctNames.size === 1) return namedPrefixed[0];
    if (distinctNames.size > 1) {
      throw new Error(
        `session name "${query}" is ambiguous: ${[...distinctNames].join(', ')}`,
      );
    }
  }
  return null;
}

/**
 * Read the most recent session name from `meta.json` or `transcript.jsonl` (`session-name` events).
 */
export function readSessionName(session) {
  let latest = typeof session?.name === 'string' ? session.name : '';
  if (session?.dir) {
    for (const ev of readTranscript(session.dir)) {
      if (ev.type === 'session-name' && typeof ev.name === 'string') {
        latest = ev.name;
      }
    }
  }
  return latest;
}

/**
 * Ledger-shaped segment specs from a session directory, oldest first.
 * @param {string} dir
 * @param {{sandbox?: any, model?: object, prompts?: object}} [opts]
 */
export function replaySegments(dir, opts = {}) {
  const { sandbox = null, model = null, prompts = DEFAULT_PROMPTS } = opts;
  const specs = [];
  let pendingOps = null;

  const flushInterruptedOps = () => {
    if (!pendingOps) return;
    const ops = pendingOps;
    pendingOps = null;
    specs.push({
      type: 'op-result',
      label: 'batch interrupted',
      role: 'user',
      text: synthesizeInterruptedOps(ops),
    });
  };

  let completedTurns = 0;
  /** Latest partial turn captured before a cancel/error, cleared once a later event supersedes it. */
  let pendingPartial = null;

  for (const ev of readTranscript(dir)) {
    switch (ev.type) {
      case 'user':
        flushInterruptedOps();
        pendingPartial = null;
        if (ev.text) {
          specs.push({
            type: 'user',
            label: firstLine(ev.text) || 'user',
            role: 'user',
            text: ev.text,
          });
        }
        break;

      case 'steer':
        flushInterruptedOps();
        pendingPartial = null;
        if (ev.text) {
          specs.push({
            type: 'user',
            label: `steer: ${firstLine(ev.text)}`,
            role: 'user',
            text: steerPrompt(ev.text, prompts),
          });
        }
        break;

      case 'paste':
        if (ev.text) {
          specs.push({
            type: 'paste',
            label: ev.label || 'paste',
            role: 'user',
            text: ev.text,
          });
        }
        break;

      case 'attachment': {
        const seg = restoreAttachment(ev, { sandbox, model });
        if (seg) specs.push(seg);
        break;
      }

      case 'assistant':
        flushInterruptedOps();
        pendingPartial = null;
        completedTurns++;
        // The assistant text still carries its da_ops block verbatim, which is what
        // lets the model reason about the results that follow it. If an earlier Gemini
        // turn leaked an unsplit `<ctrl94>`...`<ctrl95>` monologue into `ev.text`,
        // split the reasoning out onto `thinking` so resuming an older session cleans
        // the ledger instead of carrying the leak forward.
        if (ev.text) {
          const split = !ev.thinking ? splitLeakedGeminiText(ev.text) : null;
          const cleanText = split?.leaked && split.text ? split.text : ev.text;
          const cleanThinking =
            ev.thinking || (split?.leaked && split.thinking ? split.thinking : undefined);
          specs.push({
            type: 'assistant',
            label: 'assistant',
            role: 'assistant',
            text: cleanText,
            ...(cleanThinking ? { thinking: cleanThinking } : {}),
          });
        }
        break;

      case 'assistant-partial':
        // Recorded on mid-stream error or operator cancel; only kept if no later turn
        // or retry (`stream-stall-nudge`, `assistant`, or fresh `user`) superseded it.
        pendingPartial = ev;
        break;

      case 'empty-turn':
        pendingPartial = null;
        completedTurns++;
        break;

      case 'repetition-stop':
        // Degenerate repeating output was deliberately aborted so it never enters the ledger.
        pendingPartial = null;
        completedTurns++;
        break;

      case 'ops':
        if (Array.isArray(ev.ops) && ev.ops.length) pendingOps = ev.ops;
        break;

      case 'ops-rejected': {
        pendingOps = null;
        const errSummary = summarizeReplayErrors(ev.errors);
        specs.push({
          type: 'op-result',
          label: 'batch rejected',
          role: 'user',
          text: `Batch not applied (${errSummary}). Disk was unchanged.`,
          _zeroEffectSummary: errSummary,
        });
        break;
      }

      case 'parse-error': {
        pendingOps = null;
        const errSummary = `malformed da_ops (${firstLine(ev.error || 'parse error')})`;
        specs.push({
          type: 'op-result',
          label: 'parse error',
          role: 'user',
          text: `Malformed da_ops block (${ev.error || 'parse error'}). Nothing was executed.`,
          _zeroEffectSummary: errSummary,
        });
        break;
      }

      case 'stream-stall-nudge': {
        pendingOps = null;
        pendingPartial = null;
        completedTurns++;
        const msg = ev.message || 'stream timeout';
        const errSummary = `stream interrupted (${firstLine(msg)})`;
        if (ev.text) {
          specs.push({
            type: 'assistant',
            label: 'interrupted turn',
            role: 'assistant',
            text: `${ev.text}\n\n[stream cut off before completion]`,
          });
        }
        specs.push({
          type: 'op-result',
          label: 'stream stalled (nudge)',
          role: 'user',
          text: `Response stream stalled mid-turn (${msg}). Nothing from that partial turn was executed.`,
          _zeroEffectSummary: errSummary,
        });
        break;
      }

      case 'ops-result': {
        pendingOps = null;
        const shellStopped = (ev.errors || []).some((e) => e.op === 'shell');
        const zeroEffect =
          ev.status === 'plan-failed' || (ev.status === 'apply-failed' && !shellStopped);
        const errSummary = zeroEffect ? summarizeReplayErrors(ev.errors) : null;
        if (!zeroEffect) compressPriorReplayFailures(specs);
        specs.push({
          type: 'op-result',
          label: ev.label || `batch ${ev.status || 'result'}`,
          role: 'user',
          text: ev.text || synthesizeResults(ev),
          ...(errSummary ? { _zeroEffectSummary: errSummary } : {}),
        });
        break;
      }

      case 'native-calls':
        // A batch that arrived as a native tool call is not in the logged assistant
        // text. Its fenced equivalent is logged here; put it back on the turn it came
        // from, so the results that follow answer a request the model can see.
        if (ev.block) {
          const last = specs.at(-1);
          if (last?.type === 'assistant') last.text = `${last.text}\n\n${ev.block}`;
          else specs.push({ type: 'assistant', label: 'assistant', role: 'assistant', text: ev.block });
        }
        break;

      case 'operator-shell':
        pendingPartial = null;
        if (ev.notRun) {
          specs.push({
            type: 'shell',
            label: `sh ${ev.cmd} (not run)`,
            role: 'user',
            text: `The operator tried to run a shell command in an earlier session, but it was not run:\n$ ${ev.cmd}\n${ev.notRun}`,
          });
        } else {
          specs.push({
            type: 'shell',
            label: `sh ${ev.cmd}`,
            role: 'user',
            text:
              `The operator ran a shell command in an earlier session:\n$ ${ev.cmd}\n` +
              `exit ${ev.exitCode}\n(output not retained in the session log)`,
          });
        }
        break;

      case 'operator-tx':
        pendingPartial = null;
        specs.push({
          type: 'op-result',
          label: ev.ok === false
            ? `tx (operator, failed): ${firstLine(ev.code)}`
            : `tx (operator): ${firstLine(ev.code)}`,
          role: 'user',
          text:
            ev.text ||
            `The operator ran a \`tx\` script in an earlier session:\n\`\`\`js\n${ev.code || ''}\n\`\`\``,
        });
        break;

      case 'context-clear':
        pendingOps = null;
        pendingPartial = null;
        specs.length = 0;
        break;

      case 'compact':
        applyReplayedCompact(specs, ev);
        break;

      default:
        break;
    }
  }
  flushInterruptedOps();
  recoverUnfinishedStream(dir, specs, { completedTurns, pendingPartial });
  return specs;
}

/**
 * Recover a turn that was still streaming (`stream.jsonl` status `open`, or a terminal
 * `assistant-partial` on crash/cancel) when the previous session ended before an
 * `assistant` transcript entry was written.
 *
 * Without this, a `SIGKILL`, power loss, or network drop mid-turn silently threw away
 * tens of thousands of tokens of streamed reasoning/text that `StreamLog` already flushed
 * to disk, leaving the resumed model with an unanswered user turn and zero memory of what
 * it had just derived.
 */
function recoverUnfinishedStream(dir, specs, { completedTurns, pendingPartial }) {
  // Only recover when the conversation ends on a `user`-role segment waiting on the model.
  const lastSpec = specs.at(-1);
  if (specs.length && lastSpec?.role !== 'user') return false;

  const streamTurns = readStream(dir);
  const tailStream = streamTurns
    .filter((t) => t.turn > completedTurns && t.status !== 'ok')
    .at(-1);

  let rawText = '';
  let rawThinking = '';
  let status = 'open';
  let error = null;

  if (tailStream) {
    const attemptText = tailStream.attemptText ?? tailStream.text ?? '';
    const attemptThinking = tailStream.attemptThinking ?? tailStream.thinking ?? '';
    if (attemptText || attemptThinking) {
      rawText = attemptText;
      rawThinking = attemptThinking;
      status = tailStream.status || 'open';
      error = tailStream.error || null;
    }
  }
  if (!rawText && !rawThinking && pendingPartial && (pendingPartial.text || pendingPartial.thinking)) {
    rawText = pendingPartial.text || '';
    rawThinking = pendingPartial.thinking || '';
    status = pendingPartial.reason || 'interrupted';
    error = pendingPartial.error || null;
  }
  if (!rawText && !rawThinking) return false;

  const split = !rawThinking && rawText ? splitLeakedGeminiText(rawText) : null;
  const cleanText = split?.leaked ? split.text || '' : rawText;
  const cleanThinking =
    rawThinking || (split?.leaked && split.thinking ? split.thinking : '');

  if (!cleanText.trim() && !cleanThinking.trim()) return false;

  const why =
    status === 'cancelled'
      ? 'cancelled by operator'
      : error
        ? `error: ${firstLine(error)}`
        : 'process terminated mid-stream';

  const partialBody = cleanText.trim()
    ? `${cleanText}\n\n[stream interrupted before completion (${why}) — nothing from this partial turn was executed]`
    : `[turn interrupted during reasoning (${why}; ${cleanThinking.length.toLocaleString()} chars of thinking recovered, no visible text emitted yet) — nothing was executed]`;

  const prosePreview = extract(cleanText).prose || cleanText;
  specs.push({
    type: 'assistant',
    label: firstLine(prosePreview) || 'interrupted stream (recovered)',
    role: 'assistant',
    text: partialBody,
    ...(cleanThinking ? { thinking: cleanThinking } : {}),
    _recoveredStream: true,
  });
  specs.push({
    type: 'op-result',
    label: 'stream interrupted',
    role: 'user',
    text:
      `Previous session ended while the turn above was still streaming (${why}). ` +
      `No \`da_ops\` from that partial turn were executed.`,
    _recoveredStream: true,
  });
  return true;
}

/**
 * Restore the persisted Code Mode (`tx`) `state` scratchpad and execution history from a
 * prior session directory (`tx-state.json` + `operator-tx` / `agent-tx` transcript events).
 * @param {string} dir
 * @returns {{state: Record<string, any>, history: object[]}}
 */
export function restoreTxSession(dir) {
  let state = {};
  try {
    const raw = fs.readFileSync(path.join(dir, TX_STATE_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      state = parsed;
    }
  } catch {
    /* session predates tx-state.json or never used tx state */
  }

  const history = [];
  let seq = 1;
  for (const ev of readTranscript(dir)) {
    if (ev.type === 'operator-tx') {
      history.push({
        seq: seq++,
        ts: ev.ts ? Date.parse(ev.ts) || Date.now() : Date.now(),
        origin: 'operator',
        code: ev.code || '',
        description: ev.description || null,
        ok: ev.ok !== false,
        ...(ev.durationMs != null ? { durationMs: ev.durationMs } : {}),
        ...(ev.opsCount != null ? { opsCount: ev.opsCount } : {}),
        ...(ev.changes ? { changes: ev.changes } : {}),
        ...(ev.logs ? { logs: ev.logs } : {}),
        ...(ev.output !== undefined ? { output: ev.output } : {}),
        ...(ev.note ? { note: ev.note } : {}),
        ...(ev.error ? { error: ev.error } : {}),
      });
    } else if (ev.type === 'agent-tx') {
      history.push({
        seq: seq++,
        ts: ev.ts ? Date.parse(ev.ts) || Date.now() : Date.now(),
        origin: 'agent',
        ...(ev.turn != null ? { turn: ev.turn } : {}),
        code: ev.code || '',
        description: ev.description || null,
        ok: ev.ok !== false,
        ...(ev.opsCount != null ? { opsCount: ev.opsCount } : {}),
        ...(ev.changes ? { changes: ev.changes } : {}),
        ...(ev.logs ? { logs: ev.logs } : {}),
        ...(ev.output !== undefined ? { output: ev.output } : {}),
        ...(ev.note ? { note: ev.note } : {}),
        ...(ev.error ? { error: ev.error } : {}),
      });
    }
  }

  return { state, history: history.slice(-500) };
}

function firstLine(text) {
  if (!text) return '';
  const line = String(text).trim().split('\n')[0];
  return line.length > 70 ? line.slice(0, 67) + '…' : line;
}

/**
 * Rebuild a media attachment segment on resume when possible, or leave a concise note
 * explaining why the binary payload is absent so `[image: ...]` / `[video: ...]` in the
 * conversation never looks like a mysterious omission.
 */
function restoreAttachment(ev, { sandbox, model }) {
  const label = ev.label || `${ev.kind || 'attachment'} ${ev.name || ev.uri || ''}`.trim();

  if (ev.kind === 'youtube' && ev.uri) {
    if (!model || model.video) {
      try {
        const yt = youtubeRef(ev.uri, { minutes: ev.assumed ? undefined : ev.minutes });
        return { type: 'paste', label, role: 'user', video: yt };
      } catch {
        /* fall through to text note */
      }
    }
    return {
      type: 'paste',
      label,
      role: 'user',
      text: `[earlier session attached YouTube video ${ev.uri}; current model does not accept video]`,
    };
  }

  if (ev.kind === 'image') {
    if (ev.path && sandbox && (!model || model.vision !== false)) {
      try {
        const img = loadImage(ev.path, sandbox);
        return { type: 'paste', label, role: 'user', image: img };
      } catch {
        /* file moved/deleted or outside sandbox — fall through to note */
      }
    }
    const reason =
      model && model.vision === false
        ? 'current model has no vision support'
        : ev.path
          ? `file "${ev.path}" is no longer readable`
          : 'clipboard image bytes are not stored in the session log';
    return {
      type: 'paste',
      label,
      role: 'user',
      text: `[earlier session attached ${label}; not re-attached on resume (${reason})]`,
    };
  }

  if (ev.kind === 'video') {
    if (ev.path && sandbox && (!model || model.video)) {
      try {
        const vid = loadVideo(ev.path, sandbox);
        return { type: 'paste', label, role: 'user', video: vid };
      } catch {
        /* file moved/deleted or outside sandbox — fall through to note */
      }
    }
    const reason =
      model && !model.video
        ? 'current model does not accept video'
        : ev.path
          ? `file "${ev.path}" is no longer readable`
          : 'video bytes are not stored in the session log';
    return {
      type: 'paste',
      label,
      role: 'user',
      text: `[earlier session attached ${label}; not re-attached on resume (${reason})]`,
    };
  }

  return null;
}

/**
 * Replay a logged compaction/summarization summary so old sessions that already
 * compressed dozens of turns keep their dense summary instead of hitting the replay
 * budget raw and losing those turns un-summarized.
 */
function applyReplayedCompact(specs, ev) {
  if (!ev?.summary?.text) return;
  const count = Number(ev.summary.replacedCount) || 0;
  if (count > 0) {
    let remaining = count;
    let firstRemoved = -1;
    for (let i = 0; i < specs.length && remaining > 0; ) {
      const s = specs[i];
      if ((s.type === 'user' || s.type === 'assistant') && !s.pinned) {
        if (firstRemoved === -1) firstRemoved = i;
        specs.splice(i, 1);
        remaining--;
      } else {
        i++;
      }
    }
    const summarySpec = {
      type: 'summary',
      label: ev.summary.label || `summary of ${count} earlier turns`,
      role: 'user',
      text: ev.summary.text,
      pinned: true,
    };
    if (firstRemoved >= 0) specs.splice(firstRemoved, 0, summarySpec);
    else specs.unshift(summarySpec);
  } else {
    specs.push({
      type: 'summary',
      label: ev.summary.label || 'summary',
      role: 'user',
      text: ev.summary.text,
      pinned: true,
    });
  }
}

/**
 * A transcript with `ops` and no matching `ops-result` ended mid-batch (crash, SIGKILL,
 * or a hung command that forced the terminal closed). Tell the resumed model what was in
 * flight so it verifies disk state instead of blindly re-applying file edits.
 */
function synthesizeInterruptedOps(ops) {
  const lines = [
    'Batch interrupted — the previous session ended while these ops were running, so no ops-result was recorded:',
  ];
  ops.forEach((o, i) => {
    const detail =
      o.path || o.cmd || o.description || (o.from ? `${o.from} -> ${o.to}` : '');
    lines.push(`  [${i}] ${o.op}${detail ? `: ${detail}` : ''}`);
  });
  lines.push(
    'Earlier file changes in this batch may already be applied on disk — read files to verify before re-applying.',
  );
  return lines.join('\n');
}

function readPersistedCalibrator(session) {
  if (session?.calibrator) return session.calibrator;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(session.dir, 'meta.json'), 'utf8'));
    return meta?.calibrator || null;
  } catch {
    return null;
  }
}

/**
 * Replay a session into a ledger. Must be called after `ledger.setSystem`, so the
 * budget accounts for the cached prefix.
 *
 * @param {import('../context/ledger.js').Ledger} ledger
 * @param {{id: string, dir: string, model?: string, calibrator?: {ratio: number, samples: number}}} session
 * @param {{sandbox?: any, model?: object, prompts?: object, replayBudget?: number}} [opts]
 * @returns {{id: string, turns: number, segments: number, omitted: number, calibrated: boolean}}
 */
export function restoreLedger(ledger, session, opts = {}) {
  if (!fs.existsSync(session.dir)) {
    throw new Error(`session ${session.id} is no longer on disk at ${session.dir}`);
  }

  // Restore TokenCalibrator heuristic before sizing the replay budget, provided we are
  // resuming onto the same model (or no target model was specified). A different model
  // family has its own tokenizer ratio and recalibrates on turn 1.
  let calibrated = false;
  const savedCal = readPersistedCalibrator(session);
  const sameModel = !opts.model?.id || !session.model || opts.model.id === session.model;
  if (savedCal && sameModel && ledger.calibrator?.restore) {
    calibrated = ledger.calibrator.restore(savedCal);
  }

  const specs = replaySegments(session.dir, opts);
  const budgetFrac = opts.replayBudget ?? REPLAY_BUDGET;
  const applyCal = (n) => (ledger.calibrator ? ledger.calibrator.apply(n) : n);
  const budget = Math.max(
    0,
    Math.floor(ledger.limit * budgetFrac) - applyCal(ledger.systemTokens),
  );
  const kept = trimToBudget(specs, budget, applyCal);

  if (kept.omitted) {
    ledger.add({
      type: 'summary',
      label: `${kept.omitted} earlier segment(s) omitted on resume`,
      role: 'user',
      text:
        `[resumed from session ${session.id}; the ${kept.omitted} oldest segment(s) ` +
        `did not fit the replay budget and were omitted. The full transcript is at ` +
        `${session.dir}.]`,
      pinned: true,
    });
  }
  let recoveredStream = false;
  for (const spec of kept.specs) {
    const { _recoveredStream, ...clean } = spec;
    if (_recoveredStream) recoveredStream = true;
    ledger.add(clean);
  }

  return {
    id: session.id,
    turns: kept.specs.filter((s) => s.type === 'user').length,
    segments: kept.specs.length,
    omitted: kept.omitted,
    calibrated,
    ...(recoveredStream ? { recoveredStream: true } : {}),
  };
}

/**
 * Keep the newest segments that fit. Unpinned op-results go first — they are
 * re-derivable by re-reading the file, which is the same reasoning auto-compaction uses.
 * Pinned summaries survive the op-result pass and only drop if the entire window is tiny.
 */
function trimToBudget(specs, budget, applyCal = (n) => n) {
  const sized = specs.map((s) => ({ spec: s, tokens: applyCal(specTokens(s)) }));
  let total = sized.reduce((n, s) => n + s.tokens, 0);
  const dropped = new Set();

  for (const pass of [
    (s) => s.spec.type === 'op-result' && !s.spec.pinned,
    (s) => !s.spec.pinned,
    () => true,
  ]) {
    for (const s of sized) {
      if (total <= budget) break;
      if (dropped.has(s) || !pass(s)) continue;
      dropped.add(s);
      total -= s.tokens;
    }
  }

  return {
    specs: sized.filter((s) => !dropped.has(s)).map((s) => s.spec),
    omitted: dropped.size,
  };
}

/** Match `Ledger.add` token estimation so replay budgeting agrees with live accounting. */
function specTokens(spec) {
  if (spec.video) return spec.video.tokens ?? 0;
  if (spec.image) return spec.image.tokens ?? 0;
  return estimate(spec.text || '');
}

function summarizeReplayErrors(errors = []) {
  if (!Array.isArray(errors) || !errors.length) return 'batch failed';
  const head = errors.slice(0, 3).map((e) => {
    const clean = String(e.message || 'failed').split('\n')[0].trim();
    const short = clean.length > 120 ? `${clean.slice(0, 117)}…` : clean;
    return `op[${e.index}] ${e.op}: ${short}`;
  });
  if (errors.length > 3) head.push(`+${errors.length - 3} more`);
  return head.join('; ');
}

/**
 * Compress earlier zero-effect failed turns (`plan-failed`, `ops-rejected`, `parse-error`,
 * or rolled-back non-shell `apply-failed`) in the replay list once a later turn succeeds.
 */
function compressPriorReplayFailures(specs) {
  for (let i = 0; i < specs.length; i++) {
    const res = specs[i];
    if (!res?._zeroEffectSummary) continue;
    const summary = res._zeroEffectSummary;
    delete res._zeroEffectSummary;
    res.text = `Batch not applied (${summary}). Disk was unchanged; resolved in a later turn.`;
    res.label = 'batch rejected (compressed)';

    const prev = i > 0 ? specs[i - 1] : null;
    if (prev && prev.type === 'assistant' && prev.text) {
      const prose = (extract(prev.text).prose || '').trim();
      const oneLineSummary = String(summary || 'batch failed').replace(/\r?\n/g, ' ');
      const stubBlock =
        `\`\`\`da_ops\n` +
        `// superseded failed batch omitted (${oneLineSummary}; nothing was applied)\n` +
        `\`\`\``;
      prev.text = prose ? `${prose}\n\n${stubBlock}` : stubBlock;
      prev.label = `superseded: ${firstLine(summary)}`;
    }
  }
}

/** Older transcripts logged per-op status but not the formatted result text. */
function synthesizeResults(ev) {
  const lines = [`Batch ${ev.status || 'result'} (reconstructed on resume).`];
  for (const r of ev.results || []) {
    lines.push(`  [${r.index}] ${r.op}: ${r.ok ? 'ok' : 'failed'}`);
  }
  for (const e of ev.errors || []) {
    lines.push(`  ! [${e.index}] ${e.op}: ${e.message}`);
  }
  return lines.join('\n');
}