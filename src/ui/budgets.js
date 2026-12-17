/**
 * Live Thinking & Output Budget Ladders + Bridge Control Relay (`src/ui/budgets.js`).
 *
 * Lets the operator dial `cfg.thinkBudget` (`off` ↔ `256` .. `32k` ↔ `auto`) and
 * `cfg.maxTokens` (`1k` .. `128k`) mid-stream with `Alt+-/=` (`Alt+↑/↓`, or opt-in
 * `DAVAI_MOUSE=1` `Alt/Shift+Wheel`) and `Alt+,/.` (`Alt+Shift+↑/↓`), and trigger
 * instant KV-cached `act_now` ("Stop Thinking & Act") over Baffle's bridge.
 */
import { formatTokens } from './theme.js';

/** `0` = off (`enable_thinking: false`), `null` = auto (uncapped up to `maxTokens`). */
export const THINK_BUDGET_STEPS = [0, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, null];

export const OUT_BUDGET_STEPS = [1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072];

/**
 * Parse a thinking budget string/number (`"off"`, `"0"`, `"512"`, `"2k"`, `"auto"`).
 * Returns `0` (off), positive integer tokens, `null` (auto), or `undefined` if invalid.
 */
export function parseThinkBudget(raw) {
  if (raw === null) return null;
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return raw <= 0 ? 0 : Math.max(64, Math.trunc(raw));
  }
  const s = String(raw).trim().toLowerCase();
  if (
    !s ||
    s === 'auto' ||
    s === 'on' ||
    s === 'true' ||
    s === 'enable' ||
    s === 'enabled' ||
    s === 'max' ||
    s === 'inf' ||
    s === 'unlimited' ||
    s === 'default'
  ) {
    return null;
  }
  if (s === '0' || s === 'off' || s === 'none' || s === 'false' || s === 'skip') {
    return 0;
  }
  const km = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(s);
  if (!km) return undefined;
  const mult = km[2] === 'm' ? 1048576 : km[2] === 'k' ? 1024 : 1;
  const val = Math.round(Number(km[1]) * mult);
  return val <= 0 ? 0 : Math.max(64, val);
}

/** Parse an output token budget (`"4k"`, `"65536"`, etc.) clamped to `[256, modelMax]`. */
export function parseOutBudget(raw, modelMax = 65536) {
  const s = String(raw ?? '').trim().toLowerCase();
  const km = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(s);
  if (!km) return undefined;
  const mult = km[2] === 'm' ? 1048576 : km[2] === 'k' ? 1024 : 1;
  const val = Math.round(Number(km[1]) * mult);
  const cap = Number.isFinite(modelMax) && modelMax > 0 ? modelMax : 131072;
  return Math.min(cap, Math.max(256, val));
}

export function formatThinkBudget(thinkBudget) {
  if (thinkBudget === 0) return 'off';
  if (thinkBudget == null || !Number.isFinite(thinkBudget)) return 'auto';
  return formatTokens(thinkBudget);
}

/**
 * Step `thinkBudget` up (`dir > 0`) or down (`dir < 0`) along `THINK_BUDGET_STEPS`.
 * Rolling down one notch from `auto` (`null`) engages a crisp `4k` cap immediately.
 */
export function stepThinkBudget(current, dir) {
  const stepDir = dir >= 0 ? 1 : -1;
  if (current == null || !Number.isFinite(current)) {
    return stepDir < 0 ? 4096 : null;
  }
  if (current <= 0) {
    return stepDir > 0 ? 256 : 0;
  }
  const numericSteps = THINK_BUDGET_STEPS.filter((x) => typeof x === 'number' && x > 0);
  if (stepDir > 0) {
    const higher = numericSteps.find((x) => x > current);
    return higher !== undefined ? higher : null;
  }
  const lower = [...numericSteps].reverse().find((x) => x < current);
  return lower !== undefined ? lower : 0;
}

/**
 * Step `maxTokens` up (`dir > 0`) or down (`dir < 0`) within `[1024, modelMax]`.
 */
export function stepOutBudget(current, dir, modelMax = 65536) {
  const cap = Number.isFinite(modelMax) && modelMax > 0 ? modelMax : 65536;
  const cur = Number.isFinite(current) && current > 0 ? current : Math.min(16384, cap);
  const ladder = [...new Set([...OUT_BUDGET_STEPS.filter((x) => x <= cap), cap])].sort((a, b) => a - b);
  if (dir >= 0) {
    const higher = ladder.find((x) => x > cur);
    return higher !== undefined ? higher : cap;
  }
  const lower = [...ladder].reverse().find((x) => x < cur);
  return lower !== undefined ? lower : ladder[0] || 1024;
}

/**
 * Relay a live mid-stream control command (`act_now` or `set_budgets`) to Baffle's Modal bridge
 * (either directly in-process via `session.bridgeLink.control` or over loopback HTTP `/v1/control`).
 */
export function sendBridgeControl(session, payload) {
  if (!session) return { ok: false, handledInStream: false };
  if (typeof session.bridgeLink?.control === 'function') {
    try {
      return session.bridgeLink.control(payload) || { ok: true, handledInStream: false };
    } catch {
      return { ok: false, handledInStream: false };
    }
  }
  const base = String(session.cfg?.baseURL || '').trim();
  if (
    /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+/i.test(base) &&
    session._controlEndpointUnsupported !== base
  ) {
    const root = base.replace(/\/+$/, '');
    const url = root.endsWith('/v1') ? `${root}/control` : `${root}/v1/control`;
    const apiKey = session.cfg?.keys?.[session.cfg?.provider] || 'baffle-local';
    const verifyPromise = fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(1500),
    })
      .then(async (res) => {
        if (res.status === 404 || res.status === 405 || res.status === 501) {
          session._controlEndpointUnsupported = base;
          return { ok: false, handledInStream: false };
        }
        if (!res.ok) return { ok: false, handledInStream: false };
        const data = await res.json().catch(() => ({}));
        return {
          ok: data?.ok !== false,
          handledInStream: data?.handledInStream !== false && data?.ok !== false,
        };
      })
      .catch(() => ({ ok: false, handledInStream: false }));
    return { ok: true, asyncHttp: true, verifyPromise };
  }
  return { ok: false, handledInStream: false };
}