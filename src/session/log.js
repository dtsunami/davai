/**
 * Session logging (req 6). $DAVAI_HOME/sessions/<iso-ts>-<id>/
 *
 *   meta.json         provider, model, cwd, argv, start/end, token and cost totals
 *   transcript.jsonl  one object per event
 *   stream.jsonl      raw streamed deltas, written as they arrive (StreamLog)
 *   tx-state.json     live Code Mode (`tx`) `state` scratchpad, persisted atomically
 *   journal.jsonl     the undo log (written by Journal)
 *   snaps/            pre-change file snapshots
 *
 * transcript.jsonl is the durable *result* of a turn; stream.jsonl is what was on
 * screen while it ran. They overlap on a turn that finishes and diverge on one that
 * does not, which is the only time it matters.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Journal } from '../agent/journal.js';
import { StreamLog } from './stream.js';
import { FlightRecorder } from './flight.js';

export const TX_STATE_FILE = 'tx-state.json';
/** Cap persisted `txState` so an accidental multi-hundred-MB scratchpad never stalls turns. */
const MAX_TX_STATE_BYTES = 4 * 1024 * 1024;

/**
 * Sanitize a VM-mutated `txState` object into a plain JSON-safe tree (handling `node:vm`
 * cross-realm prototypes, `BigInt`, `Map`/`Set`, `undefined`, functions, and cycles).
 */
function sanitizeTxValue(value, seen = new WeakSet()) {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    return value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return value.toString();
  if (
    value === undefined ||
    typeof value === 'function' ||
    typeof value === 'symbol'
  ) {
    return undefined;
  }
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (value instanceof Date) return value.toISOString();
    if (value instanceof RegExp) return value.toString();
    if (Array.isArray(value)) {
      return value.map((item) => {
        const v = sanitizeTxValue(item, seen);
        return v === undefined ? null : v;
      });
    }
    const tag = Object.prototype.toString.call(value);
    if (tag === '[object Date]') return new Date(Number(value)).toISOString();
    if (tag === '[object RegExp]') return String(value);
    if (tag === '[object Set]') {
      return [...value].map((item) => {
        const v = sanitizeTxValue(item, seen);
        return v === undefined ? null : v;
      });
    }
    if (tag === '[object Map]') {
      const obj = {};
      for (const [k, v] of value.entries()) {
        const clean = sanitizeTxValue(v, seen);
        if (clean !== undefined) obj[String(k)] = clean;
      }
      return obj;
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const clean = sanitizeTxValue(v, seen);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Anything that looks like a credential is redacted on the way in. */
const SECRET = /\b(sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{16,}|AIza[A-Za-z0-9_-]{20,})\b/g;

/**
 * A base URL reduced to origin + path. Credentials are sometimes carried in a query
 * string (`?token=…`, `?key=…`), and `redact` above only catches known key prefixes and
 * key-ish property names — neither of which fires on a URL in a plain string field.
 * Dropping the query entirely is cheaper than enumerating the ways a secret hides in one.
 */
export function safeEndpoint(url) {
  if (!url) return null;
  try {
    const u = new URL(String(url));
    return `${u.origin}${u.pathname}`.replace(/\/$/, '');
  } catch {
    return '(unparseable)';
  }
}

export function redact(value) {
  if (typeof value === 'string') return value.replace(SECRET, '<redacted>');
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /key|token|secret|password/i.test(k) && typeof v === 'string' ? '<redacted>' : redact(v);
    }
    return out;
  }
  return value;
}

export function normalizeSessionName(raw) {
  return String(raw ?? '')
    .replace(/\p{Cc}+/gu, ' ')
    .trim()
    .replace(/^(?:davai|baffle)-/i, '')
    .trim()
    .slice(0, 80);
}

export function formatTabTitle(name = '') {
  const clean = normalizeSessionName(name);
  return clean ? `davai-${clean}` : 'davai';
}

export class SessionLog {
  /** @param {{home: string, cfg: object, id?: string, resumedFrom?: string, name?: string}} opts */
  constructor({ home, cfg, id, resumedFrom, name }) {
    this.id = id || crypto.randomBytes(5).toString('hex');
    this.name = normalizeSessionName(name ?? cfg?.sessionName ?? '');
    this.tabTitle = formatTabTitle(this.name);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.dir = path.join(home, 'sessions', `${stamp}-${this.id}`);
    fs.mkdirSync(this.dir, { recursive: true });
    this.transcriptFile = path.join(this.dir, 'transcript.jsonl');
    // Owned here so every consumer of a SessionLog gets streamed output and hang/crash
    // breadcrumbs persisted without opting in. Test fakes omit both; call sites use `?.`.
    this.stream = new StreamLog({ dir: this.dir });
    this.flight = new FlightRecorder({ dir: this.dir });
    this.startedAt = Date.now();
    this.totals = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, ops: 0 };

    this.meta = {
      id: this.id,
      ...(this.name ? { name: this.name, tabTitle: this.tabTitle } : {}),
      startedAt: new Date().toISOString(),
      cwd: cfg.cwd,
      provider: cfg.provider,
      // Which server received the request. The adapters resolve this per provider and it
      // is absent from the transcript otherwise, so a session against a proxy was
      // indistinguishable from one against the vendor. Query strings are dropped: a
      // base URL is a place where a token is sometimes smuggled, and `redact` only
      // matches known key shapes and key-ish property names.
      baseURL: safeEndpoint(cfg.baseURL),
      model: cfg.model.id,
      effort: cfg.effort,
      roDirs: cfg.roDirs,
      argv: process.argv.slice(2),
      ...(resumedFrom ? { resumedFrom } : {}),
    };
    this.#writeMeta();
  }

  #writeMeta() {
    fs.writeFileSync(
      path.join(
        this.dir,
        'meta.json',
      ),
      JSON.stringify(
        redact({
          ...this.meta,
          totals: this.totals,
          ...(this.calibrator ? { calibrator: this.calibrator } : {}),
        }),
        null,
        2,
      ) + '\n',
    );
  }

  /** @param {string} type @param {object} data */
  event(type, data = {}) {
    const line = JSON.stringify(redact({ ts: new Date().toISOString(), type, ...data }));
    try {
      fs.appendFileSync(this.transcriptFile, line + '\n');
    } catch {
      /* logging must never take down the REPL */
    }
  }

  /**
   * Set or clear the human-friendly session & terminal/browser tab name (`davai-<name>`).
   */
  setName(rawName, { source = 'operator', silent = false } = {}) {
    this.name = normalizeSessionName(rawName);
    this.tabTitle = formatTabTitle(this.name);
    if (this.name) {
      this.meta.name = this.name;
      this.meta.tabTitle = this.tabTitle;
    } else {
      delete this.meta.name;
      delete this.meta.tabTitle;
    }
    this.#writeMeta();
    if (!silent) {
      this.event('session-name', { name: this.name, tabTitle: this.tabTitle, source });
    }
    return { name: this.name, tabTitle: this.tabTitle, source };
  }

  /**
   * Persist the live `TokenCalibrator` snapshot alongside turn usage in `meta.json`, so
   * `--resume` starts with calibrated token estimates immediately on turn 0 rather than
   * under-reporting context usage until the first API round-trip reconciles it.
   * @param {{ratio: number, samples: number}|null} snap
   */
  setCalibrator(snap) {
    if (!snap) return;
    this.calibrator = snap;
  }

  addUsage(usage, cost, estimated = false) {
    this.totals.in += usage.in || 0;
    this.totals.out += usage.out || 0;
    this.totals.cacheRead += usage.cacheRead || 0;
    this.totals.cacheWrite += usage.cacheWrite || 0;
    // costUnknown stays for sessions logged before FALLBACK_PRICE existed.
    if (cost == null) this.totals.costUnknown = true;
    else this.totals.cost += cost;
    if (estimated) this.totals.costEstimated = true;
    this.totals.turns++;
    // Rewritten per turn, not only at close. A session killed with ctrl+c, a crash or a
    // `kill -9` left meta.json reporting the totals it had at construction — zero — which
    // is what a crash forensics read gets and all `--sessions` had to show. The file is a
    // few hundred bytes once per turn.
    this.#writeMeta();
  }

  addOps(n) {
    this.totals.ops += n;
    this.#writeMeta();
  }

  /**
   * Atomically persist the live Code Mode (`tx`) `state` scratchpad to `tx-state.json`
   * so `--resume` restores `state` keys that the replayed transcript says exist.
   * Removes the sidecar when `state` is empty so `/tx --clear-state` persists cleanly.
   * @param {Record<string, any>|null|undefined} state
   */
  saveTxState(state) {
    const target = path.join(this.dir, TX_STATE_FILE);
    try {
      const clean =
        state && typeof state === 'object' && !Array.isArray(state)
          ? sanitizeTxValue(state)
          : {};
      const keys = clean && typeof clean === 'object' ? Object.keys(clean) : [];
      if (!keys.length) {
        fs.rmSync(target, { force: true });
        return { saved: true, keys: 0 };
      }
      const json = JSON.stringify(redact(clean), null, 2) + '\n';
      const bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > MAX_TX_STATE_BYTES) {
        return { saved: false, reason: 'too-large', bytes, maxBytes: MAX_TX_STATE_BYTES };
      }
      Journal.atomicWrite(target, Buffer.from(json, 'utf8'));
      return { saved: true, keys: keys.length, bytes };
    } catch {
      /* logging must never take down the REPL */
      return { saved: false, reason: 'write-error' };
    }
  }

  close(reason = 'exit') {
    this.stream.close();
    this.flight?.close(reason);
    this.meta.endedAt = new Date().toISOString();
    this.meta.durationMs = Date.now() - this.startedAt;
    this.meta.closeReason = reason;
    this.#writeMeta();
    this.event('session-end', { reason, totals: this.totals });
  }
}

/** List sessions, newest first. */
export function listSessions(home, limit = 25) {
  const root = path.join(home, 'sessions');
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(root, name, 'meta.json'), 'utf8'));
      out.push({ ...meta, dir: path.join(root, name) });
    } catch {
      /* partial session dir */
    }
  }
  return out.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1)).slice(0, limit);
}

/** Read a session's transcript events back. */
export function readTranscript(dir) {
  try {
    return fs
      .readFileSync(path.join(dir, 'transcript.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Delete sessions older than `days` or beyond `keep` count. `except` is a session
 * directory to spare — startup prunes and `--resume` both run at startup, and pruning
 * the session being resumed would empty its transcript out from under the replay.
 */
export function pruneSessions(home, { days = 30, keep = 100, except } = {}) {
  const root = path.join(home, 'sessions');
  let entries;
  try {
    entries = fs.readdirSync(root).sort();
  } catch {
    return 0;
  }
  const cutoff = Date.now() - days * 86400_000;
  let removed = 0;
  const excess = Math.max(0, entries.length - keep);
  entries.forEach((name, i) => {
    const dir = path.join(root, name);
    if (except && path.resolve(dir) === path.resolve(except)) return;
    let old;
    try {
      old = fs.statSync(dir).mtimeMs < cutoff;
    } catch {
      return;
    }
    if (old || i < excess) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        removed++;
      } catch {
        /* in use */
      }
    }
  });
  return removed;
}
