/**
 * Resolve an active `baffle serve` OpenAI-compatible E2EE Modal bridge (`--baffle [url]`).
 *
 * Reads `~/.baffle/active_bridge.json` (written by `baffle serve`) or probes an explicit
 * bridge URL (`GET <url>/models`) and produces `davai` config overrides pointing the
 * OpenAI Chat-Completions adapter at the bridge without mutating `$DAVAI_HOME/.env`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_BAFFLE_BRIDGE_URL = 'http://127.0.0.1:8090/v1';

export function resolveBaffleHomeDir(env = process.env) {
  if (env.BAFFLE_HOME?.trim()) return path.resolve(env.BAFFLE_HOME.trim());
  return path.join(os.homedir(), '.baffle');
}

export function readActiveBaffleBridge(baffleHome = resolveBaffleHomeDir()) {
  const file = path.join(baffleHome, 'active_bridge.json');
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Resolve `davai --baffle [url]` into concrete `overrides` for `loadConfig()`.
 *
 * @param {{
 *   baffleArg: string | true,
 *   existingOverrides?: Record<string, string>,
 *   baffleHome?: string,
 *   fetchImpl?: typeof fetch,
 * }} opts
 * @returns {Promise<Record<string, string>>}
 */
export async function resolveBaffleOverrides({
  baffleArg,
  existingOverrides = {},
  baffleHome = resolveBaffleHomeDir(),
  fetchImpl = globalThis.fetch,
}) {
  const active = readActiveBaffleBridge(baffleHome);
  const explicitUrl = typeof baffleArg === 'string' && baffleArg.trim() ? baffleArg.trim() : null;
  const baseURL = (explicitUrl || active?.baseURL || DEFAULT_BAFFLE_BRIDGE_URL).replace(/\/+$/, '');
  const apiKey = existingOverrides.DAVAI_OPENAI_API_KEY || active?.apiKey || 'baffle-local';

  let model = existingOverrides.DAVAI_MODEL || active?.model || null;

  // Probe live `/models` to verify the bridge is reachable and pick its served model if needed.
  try {
    const res = await fetchImpl(`${baseURL}/models`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const body = await res.json();
    const firstId = body?.data?.[0]?.id;
    if (!model && firstId) model = firstId;
  } catch (err) {
    throw new Error(
      `Could not reach Baffle OpenAI bridge at ${baseURL} (${err?.message || err}).\n` +
        `  Start one first with:  baffle serve -m inkling-2-mini --modal 1xb200`,
    );
  }

  return {
    DAVAI_PROVIDER: 'openai',
    DAVAI_OPENAI_SURFACE: 'chat',
    DAVAI_BASE_URL: baseURL,
    DAVAI_OPENAI_API_KEY: apiKey,
    ...(model ? { DAVAI_MODEL: model } : {}),
    ...(existingOverrides.DAVAI_THINKING === undefined ? { DAVAI_THINKING: 'true' } : {}),
    ...existingOverrides,
    // Force provider + chat surface + baseURL even if existingOverrides had partial defaults.
    ...(existingOverrides.DAVAI_PROVIDER ? {} : { DAVAI_PROVIDER: 'openai' }),
  };
}