import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { describe, it, expect } from 'vitest';
import { parseArgs } from '../bin/davai.js';
import { buildPortableModalEnv, resolveModalPython } from '../src/modal/launcher.js';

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

  it('throws an actionable error when no Python environment has modal installed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-modal-none-'));
    try {
      expect(() =>
        resolveModalPython({
          platform: 'linux',
          env: {},
          davaiRoot: tmp,
          probe: () => false,
        }),
      ).toThrow(/Could not find a Python environment with the `modal` package/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});