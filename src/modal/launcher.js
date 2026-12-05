/**
 * Node-side launcher for Modal Linux `davai` sessions (`scripts/modal_session.py`).
 *
 * Keeps Ink out of the path, discovers a Python interpreter with `modal` installed
 * (checking `DAVAI_MODAL_PYTHON`, local/sibling `.venv`, `$VIRTUAL_ENV`, then system
 * Python), and forwards only platform-portable settings from `~/.davai/.env` so host
 * Windows paths (`DAVAI_RO_DIRS=E:\;...`, `DAVAI_HOME=C:\...`) never leak into Linux.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import dotenv from 'dotenv';
import { resolveHome } from '../config/env.js';
import { loadSettings, settingsToDefaults } from '../config/settings.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RAW_ROOT = path.resolve(HERE, '..', '..');
export const DAVAI_ROOT = (() => {
  try {
    return fs.realpathSync(RAW_ROOT);
  } catch {
    return RAW_ROOT;
  }
})();
export const MODAL_PY_SCRIPT = path.join(DAVAI_ROOT, 'scripts', 'modal_session.py');

/**
 * Environment variables that are safe and meaningful to carry from a Windows/macOS
 * host `$DAVAI_HOME/.env` into a remote Linux container. Host filesystem paths
 * (`DAVAI_HOME`, `DAVAI_RO_DIRS`, `DAVAI_AGENTS_MD`) are intentionally omitted.
 */
export const PORTABLE_MODAL_VARS = [
  'DAVAI_ANTHROPIC_API_KEY',
  'ANTHROPIC_API_KEY',
  'DAVAI_OPENAI_API_KEY',
  'OPENAI_API_KEY',
  'DAVAI_GEMINI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DAVAI_GROK_API_KEY',
  'XAI_API_KEY',
  'GROK_API_KEY',
  'DAVAI_OPENROUTER_API_KEY',
  'OPENROUTER_API_KEY',
  'DAVAI_PROVIDER',
  'DAVAI_MODEL',
  'DAVAI_EFFORT',
  'DAVAI_MAX_TOKENS',
  'DAVAI_CONTEXT_LIMIT',
  'DAVAI_COMPACT_AT',
  'DAVAI_MAX_COST',
  'DAVAI_AGENTS_BUDGET',
  'DAVAI_TEMPERATURE',
  'DAVAI_SHELL_TIMEOUT',
  'DAVAI_STREAM_TIMEOUT',
  'DAVAI_SUDO_TTL',
  'DAVAI_THINKING',
  'DAVAI_STRICT_EVENTS',
  'DAVAI_CODE_MODE',
  'DAVAI_OPENAI_SURFACE',
  'DAVAI_OPENAI_API',
  'DAVAI_BASE_URL',
  'OPENAI_BASE_URL',
];

/**
 * Extract portable config/key variables from raw key-value layers (home `.env` + `process.env`).
 *
 * @param {Record<string, string | undefined>} homeVars
 * @param {Record<string, string | undefined>} [procEnv]
 * @returns {Record<string, string>}
 */
export function buildPortableModalEnv(homeVars = {}, procEnv = process.env) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of PORTABLE_MODAL_VARS) {
    const val = procEnv[key] ?? homeVars[key];
    if (typeof val === 'string' && val.trim() !== '') {
      out[key] = val.trim();
    }
  }
  return out;
}

/**
 * Read `$DAVAI_HOME/.env` without mutating `process.env`.
 * @param {string} [home]
 * @returns {Record<string, string>}
 */
export function readHomeEnvVars(home = resolveHome()) {
  const file = path.join(home, '.env');
  try {
    if (!fs.existsSync(file)) return {};
    return dotenv.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Walk upward from `startDir` collecting `.venv` and sibling `baffle/.venv` locations.
 * @param {string} startDir
 * @param {(dir: string) => string} venvBin
 * @returns {string[]}
 */
function ancestorVenvCandidates(startDir, venvBin) {
  const out = [];
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 6; depth++) {
    out.push(venvBin(path.join(cur, '.venv')));
    out.push(venvBin(path.join(cur, 'baffle', '.venv')));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

/**
 * Locate a Python executable that has the `modal` package installed.
 *
 * @param {{
 *   platform?: NodeJS.Platform,
 *   env?: Record<string, string | undefined>,
 *   homeVars?: Record<string, string | undefined>,
 *   cwd?: string,
 *   davaiRoot?: string,
 *   probe?: (py: string) => boolean,
 * }} [opts]
 * @returns {string}
 */
export function resolveModalPython(opts = {}) {
  const plat = opts.platform || process.platform;
  const env = opts.env || process.env;
  const homeVars = opts.homeVars || {};
  const cwd = opts.cwd || process.cwd();
  const root = opts.davaiRoot || DAVAI_ROOT;
  const win = plat === 'win32';
  const hasModal =
    opts.probe ||
    ((py) => {
      const r = spawnSync(py, ['-W', 'ignore', '-c', 'import modal'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return r.status === 0;
    });

  const venvBin = (dir) =>
    win ? path.join(dir, 'Scripts', 'python.exe') : path.join(dir, 'bin', 'python');

  const rawCandidates = [];
  if (env.DAVAI_MODAL_PYTHON?.trim()) {
    rawCandidates.push(env.DAVAI_MODAL_PYTHON.trim());
  }
  if (homeVars.DAVAI_MODAL_PYTHON?.trim()) {
    rawCandidates.push(homeVars.DAVAI_MODAL_PYTHON.trim());
  }
  if (env.VIRTUAL_ENV?.trim()) {
    rawCandidates.push(venvBin(env.VIRTUAL_ENV.trim()));
  }

  // Search upward from both the real davai repo root and the current working directory,
  // plus ~/.davai/.venv so global `npm link` shims resolve sibling workspaces anywhere.
  rawCandidates.push(...ancestorVenvCandidates(root, venvBin));
  rawCandidates.push(...ancestorVenvCandidates(cwd, venvBin));
  rawCandidates.push(venvBin(path.join(os.homedir(), '.davai', '.venv')));

  const seen = new Set();
  for (const py of rawCandidates) {
    if (seen.has(py)) continue;
    seen.add(py);
    if (fs.existsSync(py) && hasModal(py)) return py;
  }

  for (const sysPy of win ? ['python', 'py'] : ['python3', 'python']) {
    if (hasModal(sysPy)) return sysPy;
  }

  throw new Error(
    'Could not find a Python environment with the `modal` package installed.\n' +
      '  Install it with:  pip install modal && modal setup\n' +
      '  Or set DAVAI_MODAL_PYTHON in ~/.davai/.env (or PowerShell: $env:DAVAI_MODAL_PYTHON = "C:\\path\\to\\python.exe")',
  );
}

/**
 * Determine whether the subcommand is `up` (which accepts `--env-stdin` if non-interactive,
 * or passes portable env only when spawning without stealing TTY stdin).
 *
 * Note: when attaching an interactive PTY (`modal shell`), stdin MUST remain connected
 * to the user's terminal! So we pass portable keys through the child process environment
 * (`spawn(..., { env })`), where `modal_session.py` reads them in RAM and seals them into
 * `modal.Secret.from_dict(...)` — preserving real TTY stdin for `modal shell`.
 *
 * @param {string[]} modalArgs
 * @returns {Promise<number>}
 */
export async function runModalCli(modalArgs = []) {
  const home = resolveHome();
  const defaults = settingsToDefaults(loadSettings(home));
  const homeVars = { ...defaults, ...readHomeEnvVars(home) };
  const py = resolveModalPython({ homeVars });
  const portable = buildPortableModalEnv(homeVars, process.env);

  const childEnv = {
    ...process.env,
    ...portable,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONWARNINGS: 'ignore::DeprecationWarning',
  };

  return new Promise((resolve, reject) => {
    const child = spawn(py, ['-W', 'ignore', MODAL_PY_SCRIPT, ...modalArgs], {
      stdio: 'inherit',
      env: childEnv,
      windowsHide: false,
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 0));
  });
}