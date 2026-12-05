import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { describe, it, expect } from 'vitest';
import { parseArgs } from '../bin/davai.js';
import { buildPortableModalEnv, resolveModalPython } from '../src/modal/launcher.js';
import { resolveBaffleOverrides } from '../src/config/baffle.js';

describe('--baffle CLI & bridge resolution', () => {
  it('parses bare --baffle without eating prompt words, and accepts an explicit http URL', () => {
    const bare = parseArgs(['--baffle', 'explain', 'this', 'repo']);
    expect(bare.baffle).toBe(true);
    expect(bare.input).toBe('explain this repo');

    const withUrl = parseArgs(['--baffle', 'http://127.0.0.1:8099/v1', 'fix', 'tests']);
    expect(withUrl.baffle).toBe('http://127.0.0.1:8099/v1');
    expect(withUrl.input).toBe('fix tests');
  });

  it('resolves overrides from active_bridge.json and live /models probe', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-baffle-bridge-'));
    fs.writeFileSync(
      path.join(tmp, 'active_bridge.json'),
      JSON.stringify({
        baseURL: 'http://127.0.0.1:18090/v1',
        apiKey: 'tok-test',
        model: 'ripple-65b-preview',
      }),
    );
    try {
      const ov = await resolveBaffleOverrides({
        baffleArg: true,
        baffleHome: tmp,
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ data: [{ id: 'ripple-65b-preview' }] }),
        }),
      });
      expect(ov).toMatchObject({
        DAVAI_PROVIDER: 'openai',
        DAVAI_OPENAI_SURFACE: 'chat',
        DAVAI_BASE_URL: 'http://127.0.0.1:18090/v1',
        DAVAI_OPENAI_API_KEY: 'tok-test',
        DAVAI_MODEL: 'ripple-65b-preview',
        DAVAI_THINKING: 'true',
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('--modal CLI forwarding', () => {
  it('captures everything after --modal verbatim, including --help and flags', () => {
    expect(parseArgs(['--modal']).modal).toEqual([]);
    expect(parseArgs(['--modal', '--help']).modal).toEqual(['--help']);
    expect(parseArgs(['--modal', 'up', '-d', '--gpu', 'l40s']).modal).toEqual([
      'up',
      '-d',
      '--gpu',
      'l40s',
    ]);
    expect(parseArgs(['--modal', 'exec', '--', 'uname', '-a']).modal).toEqual([
      'exec',
      '--',
      'uname',
      '-a',
    ]);
  });

  it('does not interfere with ordinary prompt words mentioning modal', () => {
    const a = parseArgs(['fix', 'the', 'modal', 'dialog']);
    expect(a.modal).toBeUndefined();
    expect(a.input).toBe('fix the modal dialog');
  });
});

describe('buildPortableModalEnv', () => {
  it('forwards provider keys and model settings while stripping host filesystem paths', () => {
    const homeVars = {
      ANTHROPIC_API_KEY: 'sk-ant-test',
      DAVAI_PROVIDER: 'anthropic',
      DAVAI_MODEL: 'claude-opus-5',
      DAVAI_RO_DIRS: 'E:\\;C:\\bin\\davai;G:\\',
      DAVAI_HOME: 'C:\\Users\\lostboy\\.davai',
      DAVAI_AGENTS_MD: 'C:\\Users\\lostboy\\AGENTS.md',
    };
    const procEnv = {
      DAVAI_EFFORT: 'high',
      OPENAI_API_KEY: 'sk-proj-override',
    };
    const out = buildPortableModalEnv(homeVars, procEnv);
    expect(out).toEqual({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      OPENAI_API_KEY: 'sk-proj-override',
      DAVAI_PROVIDER: 'anthropic',
      DAVAI_MODEL: 'claude-opus-5',
      DAVAI_EFFORT: 'high',
    });
    expect(out.DAVAI_RO_DIRS).toBeUndefined();
    expect(out.DAVAI_HOME).toBeUndefined();
    expect(out.DAVAI_AGENTS_MD).toBeUndefined();
  });
});

describe('resolveModalPython', () => {
  it('prefers DAVAI_MODAL_PYTHON when it exists and passes the modal probe', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-modal-test-'));
    const fakePy = path.join(tmp, 'python.exe');
    fs.writeFileSync(fakePy, '');
    try {
      const resolved = resolveModalPython({
        platform: 'win32',
        env: { DAVAI_MODAL_PYTHON: fakePy },
        davaiRoot: tmp,
        probe: (candidate) => candidate === fakePy,
      });
      expect(resolved).toBe(fakePy);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('discovers sibling baffle/.venv from cwd even when davaiRoot lives elsewhere (e.g. C:\\bin\\davai)', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-modal-ws-'));
    const otherBin = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-modal-bin-'));
    const cwdRepo = path.join(ws, 'davai');
    const baffleVenvPy = path.join(ws, 'baffle', '.venv', 'Scripts', 'python.exe');
    fs.mkdirSync(cwdRepo, { recursive: true });
    fs.mkdirSync(path.dirname(baffleVenvPy), { recursive: true });
    fs.writeFileSync(baffleVenvPy, '');
    try {
      const resolved = resolveModalPython({
        platform: 'win32',
        env: {},
        homeVars: {},
        cwd: cwdRepo,
        davaiRoot: otherBin,
        probe: (candidate) => candidate === baffleVenvPy,
      });
      expect(resolved).toBe(baffleVenvPy);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(otherBin, { recursive: true, force: true });
    }
  });

  it('honours DAVAI_MODAL_PYTHON set inside ~/.davai/.env', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-modal-homeenv-'));
    const envPy = path.join(tmp, 'python.exe');
    fs.writeFileSync(envPy, '');
    try {
      const resolved = resolveModalPython({
        platform: 'win32',
        env: {},
        homeVars: { DAVAI_MODAL_PYTHON: envPy },
        cwd: tmp,
        davaiRoot: tmp,
        probe: (candidate) => candidate === envPy,
      });
      expect(resolved).toBe(envPy);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('throws an actionable error when no Python environment has modal installed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-modal-none-'));
    try {
      expect(() =>
        resolveModalPython({
          platform: 'linux',
          env: {},
          homeVars: {},
          cwd: tmp,
          davaiRoot: tmp,
          probe: () => false,
        }),
      ).toThrow(/Could not find a Python environment with the `modal` package/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});