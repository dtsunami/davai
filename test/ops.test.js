import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Sandbox } from '../src/agent/sandbox.js';
import { DaIgnore } from '../src/agent/daignore.js';
import { Journal } from '../src/agent/journal.js';
import { normalizeBatch, normalizeOp } from '../src/agent/ops/schema.js';
import { executeBatch, formatResults } from '../src/agent/ops/executor.js';
import { truncateMiddle } from '../src/agent/ops/readers.js';
import { buildEditSnippet } from '../src/agent/ops/writers.js';
import {
  POSIX_MODES,
  DISTINCT,
  modeOf,
  setMode,
  unlock,
  expectModePreserved,
} from './helpers/modes.js';

let root;
let ctx;
let base;

function run(rawOps, extra = {}) {
  const { ops, errors } = normalizeBatch(rawOps);
  if (errors.length) {
    return Promise.resolve({ status: 'plan-failed', results: [], errors });
  }
  return executeBatch(ops, { ...ctx, ...extra });
}

const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'davai-ops-'));
  fs.mkdirSync(path.join(base, 'project'), { recursive: true });
  root = fs.realpathSync(path.join(base, 'project'));
  fs.writeFileSync(path.join(root, 'a.js'), 'const a = 1;\nconst b = 2;\nconst a2 = 1;\n');
  fs.writeFileSync(path.join(root, 'dup.js'), 'x\nx\nx\n');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'index.js'), 'export const hi = () => "hi";\n');

  const sessionDir = path.join(base, 'session');
  fs.mkdirSync(sessionDir, { recursive: true });
  ctx = {
    sandbox: new Sandbox({ cwd: root, roDirs: [], ignore: DaIgnore.fromDir(root) }),
    journal: new Journal({ dir: sessionDir }),
    shellTimeout: 15000,
  };
});

afterEach(() => {
  try {
    fs.rmSync(base, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

describe('schema normalization', () => {
  it('accepts the {"op": ...} form', () => {
    expect(normalizeOp({ op: 'read', path: 'a.js' }, 0)).toEqual({ op: 'read', path: 'a.js' });
  });

  it('accepts the repl_agent.md shorthand', () => {
    expect(normalizeOp({ read: 'a.js', lines: [1, 2] }, 0)).toEqual({
      op: 'read',
      path: 'a.js',
      lines: [1, 2],
    });
    expect(normalizeOp({ shell: 'ls' }, 0)).toEqual({ op: 'shell', cmd: 'ls' });
  });

  it('accepts "text" as an alias for grep/glob pattern', () => {
    expect(normalizeOp({ grep: 'src', text: 'hi' }, 0)).toEqual({
      op: 'grep',
      path: 'src',
      pattern: 'hi',
    });
  });

  it('rejects unknown ops and fields', () => {
    expect(() => normalizeOp({ op: 'chmod', path: 'a' }, 0)).toThrow(/unknown op/);
    expect(() => normalizeOp({ op: 'read', path: 'a', bogus: 1 }, 0)).toThrow(/no field "bogus"/);
  });

  it('validates lines as a 1-indexed inclusive pair', () => {
    expect(() => normalizeOp({ op: 'read', path: 'a', lines: [0, 5] }, 0)).toThrow(/1-indexed/);
    expect(() => normalizeOp({ op: 'read', path: 'a', lines: [9, 2] }, 0)).toThrow(
      /min must be <= max/,
    );
  });
});

describe('read-type ops', () => {
  it('reads a line range', async () => {
    const out = await run([{ op: 'read', path: 'a.js', lines: [2, 2] }]);
    expect(out.status).toBe('ok');
    expect(out.results[0].result.content).toBe('const b = 2;');
    expect(out.results[0].result.totalLines).toBe(4);
  });

  it('lists a directory', async () => {
    const out = await run([{ op: 'list', path: '.' }]);
    expect(out.status).toBe('ok');
    expect(out.results[0].result.entries.map((e) => e.name)).toContain('src/');
  });

  it('greps literally by default', async () => {
    const out = await run([{ op: 'grep', path: '.', pattern: 'const a' }]);
    expect(out.status).toBe('ok');
    expect(out.results[0].result.matches).toHaveLength(2);
  });

  it('greps by regex when asked', async () => {
    const out = await run([{ op: 'grep', path: '.', pattern: '^const a\\d', regex: true }]);
    expect(out.results[0].result.matches).toHaveLength(1);
  });

  it('globs, tolerating the **.js typo', async () => {
    const out = await run([{ op: 'glob', path: '.', pattern: '**.js' }]);
    expect(out.status).toBe('ok');
    expect(out.results[0].result.files.sort()).toEqual(['a.js', 'dup.js', 'src/index.js']);
  });

  it('fails the batch when a file is missing', async () => {
    const out = await run([{ op: 'read', path: 'nope.js' }]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/does not exist/);
  });
});

describe('write', () => {
  it('creates a new file', async () => {
    const out = await run([{ op: 'write', path: 'new.txt', text: 'hi' }]);
    expect(out.status).toBe('ok');
    expect(read('new.txt')).toBe('hi');
  });

  it('refuses to clobber without overwrite', async () => {
    const out = await run([{ op: 'write', path: 'a.js', text: 'x' }]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/overwrite/);
    expect(read('a.js')).toMatch(/const a = 1/);
  });

  it('overwrites when told to', async () => {
    const out = await run([{ op: 'write', path: 'a.js', text: 'x', overwrite: true }]);
    expect(out.status).toBe('ok');
    expect(read('a.js')).toBe('x');
  });

  // Asserted against the mode the filesystem settled on, not the one we asked for:
  // Windows keeps only a read-only flag, so chmod 0o755 reads back 0o666 and a literal
  // 0o755 assertion tests libuv's emulation rather than davai's behaviour.
  it.runIf(POSIX_MODES)('preserves an executable bit on overwrite', async () => {
    const f = path.join(root, 'a.js');
    const out = await expectModePreserved(f, 0o755, () =>
      run([{ op: 'write', path: 'a.js', text: 'x', overwrite: true }]),
    );
    expect(out.status).toBe('ok');
    expect(read('a.js')).toBe('x');
  });

  // The Windows half of the same promise, and the one that was actually broken: the
  // read-only flag blocks rename-over, so overwrite died with EPERM at apply time.
  it('overwrites a read-only file and leaves it read-only', async () => {
    const f = path.join(root, 'a.js');
    try {
      const out = await expectModePreserved(f, DISTINCT, () =>
        run([{ op: 'write', path: 'a.js', text: 'x', overwrite: true }]),
      );
      expect(out.status).toBe('ok');
      expect(read('a.js')).toBe('x');
    } finally {
      unlock(f);
    }
  });
});

describe('replace across line endings', () => {
  const CRLF = '| Thu 1 | Oat jar | Butter paneer | Microwave. Fridge rice is done after\r\n this. |\r\n| Fri 2 | Oat jar | Thawed paneer | Pull the box to the\r\n fridge tonight |\r\n';

  beforeEach(() => {
    fs.writeFileSync(path.join(root, 'crlf.md'), CRLF);
  });

  it('matches a multi-line old that quotes CRLF text with plain newlines', async () => {
    // The real failure: a model reads a Windows file and sends back \n, because the CRs
    // were never visible to it.
    const out = await run([
      {
        op: 'replace',
        path: 'crlf.md',
        old: 'Microwave. Fridge rice is done after\n this. |',
        new: 'Microwave. Rice finished.\n Buy more. |',
      },
    ]);
    expect(out.status).toBe('ok');
    expect(read('crlf.md')).toContain('Rice finished.');
  });

  it('keeps the file CRLF rather than leaving an LF island', async () => {
    await run([
      {
        op: 'replace',
        path: 'crlf.md',
        old: 'Microwave. Fridge rice is done after\n this. |',
        new: 'Line one.\n Line two. |',
      },
    ]);
    const after = read('crlf.md');
    expect(after).toContain('Line one.\r\n Line two. |');
    expect(after).not.toMatch(/[^\r]\n Line two/);
  });

  it('still replaces both rows in one batch', async () => {
    const out = await run([
      { op: 'replace', path: 'crlf.md', old: 'Butter paneer', new: 'Dal' },
      {
        op: 'replace',
        path: 'crlf.md',
        old: 'Pull the box to the\n fridge tonight',
        new: 'Thaw overnight',
      },
    ]);
    expect(out.status).toBe('ok');
    expect(read('crlf.md')).toContain('Dal');
    expect(read('crlf.md')).toContain('Thaw overnight');
  });

  it('matches an LF file when the model sends CRLF', async () => {
    fs.writeFileSync(path.join(root, 'lf.md'), 'alpha\nbeta\ngamma\n');
    const out = await run([
      { op: 'replace', path: 'lf.md', old: 'alpha\r\nbeta', new: 'one\ntwo' },
    ]);
    expect(out.status).toBe('ok');
    expect(read('lf.md')).toBe('one\ntwo\ngamma\n');
  });

  it('still reports genuinely absent text', async () => {
    const out = await run([
      { op: 'replace', path: 'crlf.md', old: 'nowhere\n to be found', new: 'x' },
    ]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/not found/);
  });

  it('does not treat $& in the replacement as a pattern', async () => {
    const out = await run([
      { op: 'replace', path: 'crlf.md', old: 'Oat jar', new: 'cost: $& and $1', all: true },
    ]);
    expect(out.status).toBe('ok');
    expect(read('crlf.md')).toContain('cost: $& and $1');
  });
});

describe('replace', () => {
  it('replaces a unique occurrence', async () => {
    const out = await run([{ op: 'replace', path: 'a.js', old: 'const b = 2;', new: 'const b = 3;' }]);
    expect(out.status).toBe('ok');
    expect(read('a.js')).toContain('const b = 3;');
  });

  it.runIf(POSIX_MODES)('preserves an executable bit on replace', async () => {
    const f = path.join(root, 'a.js');
    const out = await expectModePreserved(f, 0o755, () =>
      run([{ op: 'replace', path: 'a.js', old: 'const b = 2;', new: 'const b = 3;' }]),
    );
    expect(out.status).toBe('ok');
    expect(read('a.js')).toContain('const b = 3;');
  });

  it('replaces in a read-only file and leaves it read-only', async () => {
    const f = path.join(root, 'a.js');
    try {
      const out = await expectModePreserved(f, DISTINCT, () =>
        run([{ op: 'replace', path: 'a.js', old: 'const b = 2;', new: 'const b = 3;' }]),
      );
      expect(out.status).toBe('ok');
      expect(read('a.js')).toContain('const b = 3;');
    } finally {
      unlock(f);
    }
  });

  it('refuses an ambiguous match', async () => {
    const out = await run([{ op: 'replace', path: 'dup.js', old: 'x', new: 'y' }]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/occurs 3 times/);
    expect(read('dup.js')).toBe('x\nx\nx\n');
  });

  it('replaces all when opted in', async () => {
    const out = await run([{ op: 'replace', path: 'dup.js', old: 'x', new: 'y', all: true }]);
    expect(out.status).toBe('ok');
    expect(read('dup.js')).toBe('y\ny\ny\n');
  });

  it('refuses when the old text is absent', async () => {
    const out = await run([{ op: 'replace', path: 'a.js', old: 'nonexistent', new: 'y' }]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/not found/);
  });
});

describe('delete', () => {
  it('deletes a file', async () => {
    const out = await run([{ op: 'delete', path: 'a.js' }]);
    expect(out.status).toBe('ok');
    expect(exists('a.js')).toBe(false);
  });

  it('refuses a directory without recursive', async () => {
    const out = await run([{ op: 'delete', path: 'src' }]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/recursive/);
    expect(exists('src')).toBe(true);
  });

  it('deletes a tree with recursive', async () => {
    const out = await run([{ op: 'delete', path: 'src', recursive: true }]);
    expect(out.status).toBe('ok');
    expect(exists('src')).toBe(false);
  });

  it('refuses to delete the working directory', async () => {
    const out = await run([{ op: 'delete', path: '.', recursive: true }]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/working directory/);
  });
});

describe('move', () => {
  it('renames a file', async () => {
    const out = await run([{ op: 'move', from: 'a.js', to: 'src/moved.js' }]);
    expect(out.status).toBe('ok');
    expect(exists('a.js')).toBe(false);
    expect(read('src/moved.js')).toMatch(/const a = 1/);
  });

  it('refuses to clobber the destination without overwrite', async () => {
    const out = await run([{ op: 'move', from: 'a.js', to: 'dup.js' }]);
    expect(out.status).toBe('plan-failed');
    expect(exists('a.js')).toBe(true);
    expect(read('dup.js')).toBe('x\nx\nx\n');
  });

  it('overwrites the destination when told to', async () => {
    const out = await run([{ op: 'move', from: 'a.js', to: 'dup.js', overwrite: true }]);
    expect(out.status).toBe('ok');
    expect(read('dup.js')).toMatch(/const a = 1/);
  });
});

describe('batch atomicity', () => {
  it('pre-validates sequential edits to the same file in the planner overlay', async () => {
    const out = await run([
      { op: 'write', path: 'a.js', text: 'q\nq\n', overwrite: true },
      { op: 'replace', path: 'a.js', old: 'q', new: 'z' },
    ]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/occurs 2 times/);
    expect(read('a.js')).toBe('const a = 1;\nconst b = 2;\nconst a2 = 1;\n');
  });

  it('rolls back earlier writes when a later op fails post-write verification at apply time', async () => {
    const out = await run([
      { op: 'write', path: 'a.js', text: 'modified\n', overwrite: true },
      { op: 'write', path: 'bad.txt', text: 'a\0b' },
    ]);
    expect(out.status).toBe('apply-failed');
    expect(read('a.js')).toBe('const a = 1;\nconst b = 2;\nconst a2 = 1;\n');
    expect(exists('bad.txt')).toBe(false);
  });

  it.runIf(POSIX_MODES)('restores an executable bit when rolling back', async () => {
    const f = path.join(root, 'a.js');
    const out = await expectModePreserved(f, 0o755, () =>
      run([
        { op: 'write', path: 'a.js', text: 'modified\n', overwrite: true },
        { op: 'write', path: 'bad.txt', text: 'a\0b' },
      ]),
    );
    expect(out.status).toBe('apply-failed');
    expect(read('a.js')).toBe('const a = 1;\nconst b = 2;\nconst a2 = 1;\n');
  });

  // Rollback copies the snapshot back over the live file, which Windows refuses on a
  // read-only target. This is the failure rollback exists to prevent, so it is the one
  // case worth running on both platforms.
  it('rolls back an edit to a read-only file, bytes and mode', async () => {
    const f = path.join(root, 'a.js');
    try {
      const out = await expectModePreserved(f, DISTINCT, () =>
        run([
          { op: 'write', path: 'a.js', text: 'modified\n', overwrite: true },
          { op: 'write', path: 'bad.txt', text: 'a\0b' },
        ]),
      );
      expect(out.status).toBe('apply-failed');
      expect(out.rollbackFailures ?? []).toEqual([]);
      expect(read('a.js')).toBe('const a = 1;\nconst b = 2;\nconst a2 = 1;\n');
    } finally {
      unlock(f);
    }
  });

  it.runIf(POSIX_MODES)('restores a private mode on a deleted file', async () => {
    const f = path.join(root, 'dup.js');
    const out = await expectModePreserved(f, 0o700, () =>
      run([
        { op: 'delete', path: 'dup.js' },
        { op: 'write', path: 'bad.txt', text: 'a\0b' },
      ]),
    );
    expect(out.status).toBe('apply-failed');
    expect(read('dup.js')).toBe('x\nx\nx\n');
    expect(exists('bad.txt')).toBe(false);
  });

  it('restores a read-only deleted file, bytes and mode', async () => {
    const f = path.join(root, 'dup.js');
    try {
      const out = await expectModePreserved(f, DISTINCT, () =>
        run([
          { op: 'delete', path: 'dup.js' },
          { op: 'write', path: 'bad.txt', text: 'a\0b' },
        ]),
      );
      expect(out.status).toBe('apply-failed');
      expect(exists('dup.js')).toBe(true);
      expect(read('dup.js')).toBe('x\nx\nx\n');
      expect(exists('bad.txt')).toBe(false);
    } finally {
      unlock(f);
    }
  });

  it('moves onto a read-only destination when told to overwrite', async () => {
    const dst = path.join(root, 'dup.js');
    try {
      setMode(dst, DISTINCT);
      const out = await run([{ op: 'move', from: 'a.js', to: 'dup.js', overwrite: true }]);
      expect(out.status).toBe('ok');
      expect(read('dup.js')).toMatch(/const a = 1/);
      expect(exists('a.js')).toBe(false);
    } finally {
      unlock(dst);
    }
  });

  it('restores a read-only file clobbered by a move, on rollback', async () => {
    const dst = path.join(root, 'dup.js');
    try {
      const out = await expectModePreserved(dst, DISTINCT, () =>
        run([
          { op: 'move', from: 'a.js', to: 'dup.js', overwrite: true },
          { op: 'write', path: 'bad.txt', text: 'a\0b' },
        ]),
      );
      expect(out.status).toBe('apply-failed');
      expect(read('dup.js')).toBe('x\nx\nx\n');
      expect(read('a.js')).toMatch(/const a = 1/);
      expect(exists('bad.txt')).toBe(false);
    } finally {
      unlock(dst);
    }
  });

  it('keeps the snapshot of a read-only tree restorable', async () => {
    const inner = path.join(root, 'src', 'index.js');
    const before = setMode(inner, DISTINCT);
    const out = await run([
      { op: 'delete', path: 'src', recursive: true },
      { op: 'write', path: 'bad.txt', text: 'a\0b' },
    ]);
    try {
      expect(out.status).toBe('apply-failed');
      expect(exists('src/index.js')).toBe(true);
      expect(read('src/index.js')).toBe('export const hi = () => "hi";\n');
      expect(modeOf(inner)).toBe(before);
    } finally {
      unlock(inner);
    }
  });

  it('applies nothing when any op fails planning', async () => {
    const out = await run([
      { op: 'write', path: 'first.txt', text: 'yes' },
      { op: 'read', path: 'missing.js' },
    ]);
    expect(out.status).toBe('plan-failed');
    expect(exists('first.txt')).toBe(false);
  });

  it('restores a deleted tree on rollback', async () => {
    const out = await run([
      { op: 'delete', path: 'src', recursive: true },
      { op: 'replace', path: 'dup.js', old: 'nope', new: 'x' },
    ]);
    expect(out.status).toBe('plan-failed');
    expect(read('src/index.js')).toMatch(/export const hi/);
  });

  it('detects self-conflicts within a batch', async () => {
    const out = await run([
      { op: 'delete', path: 'a.js' },
      { op: 'read', path: 'a.js' },
    ]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/removed earlier in this batch/);
    expect(exists('a.js')).toBe(true);
  });
});

describe('shell segregation', () => {
  const echo = process.platform === 'win32' ? 'echo hello' : 'echo hello';

  it('runs after file ops and requires approval', async () => {
    const asked = [];
    const out = await run(
      [
        { op: 'write', path: 'before.txt', text: 'x' },
        { op: 'shell', cmd: echo },
      ],
      {
        approve: async (op) => {
          asked.push(op.cmd);
          return { allow: true };
        },
      },
    );
    expect(out.status).toBe('ok');
    expect(asked).toEqual([echo]);
    expect(read('before.txt')).toBe('x');
    expect(out.results.find((r) => r.op === 'shell').result.stdout).toMatch(/hello/);
  });

  it('kills the batch when denied, keeping committed file ops', async () => {
    const out = await run(
      [
        { op: 'write', path: 'kept.txt', text: 'x' },
        { op: 'shell', cmd: echo },
      ],
      { approve: async () => ({ allow: false, reason: 'no thanks' }) },
    );
    expect(out.status).toBe('denied');
    expect(exists('kept.txt')).toBe(true);
  });

  it('reports a non-zero exit as a failed batch', async () => {
    const out = await run([{ op: 'shell', cmd: 'exit 3' }], {
      approve: async () => ({ allow: true }),
    });
    expect(out.status).toBe('apply-failed');
    expect(out.errors[0].message).toMatch(/exited 3/);
  });
});

describe('multi-hunk and regex replace, virtual overlay, grep out modes, and soft-fail reads', () => {
  it('applies multi-hunk edits in order on a single replace op', async () => {
    const out = await run([
      {
        op: 'replace',
        path: 'a.js',
        edits: [
          { old: 'const a = 1;', new: 'const a = 10;' },
          { old: 'const b = 2;', new: 'const b = 20;\nconst c = 30;' },
        ],
      },
    ]);
    expect(out.status).toBe('ok');
    expect(read('a.js')).toBe('const a = 10;\nconst b = 20;\nconst c = 30;\nconst a2 = 1;\n');
    expect(out.results[0].result).toMatchObject({ occurrences: 2, hunks: 2, delta: 1 });
  });

  it('rejects at plan time if a second hunk in edits is ambiguous or missing', async () => {
    const out = await run([
      {
        op: 'replace',
        path: 'a.js',
        edits: [
          { old: 'const a = 1;', new: 'const a = 10;' },
          { old: 'does not exist', new: 'nope' },
        ],
      },
    ]);
    expect(out.status).toBe('plan-failed');
    expect(out.errors[0].message).toMatch(/edits\[1\]: "old" text not found/);
    expect(read('a.js')).toBe('const a = 1;\nconst b = 2;\nconst a2 = 1;\n');
  });

  it('supports regex replace with capture groups and uniqueness enforcement', async () => {
    const bad = await run([
      { op: 'replace', path: 'a.js', regex: true, old: 'const (a\\d?) = 1;', new: 'let $1 = 9;' },
    ]);
    expect(bad.status).toBe('plan-failed');
    expect(bad.errors[0].message).toMatch(/matches 2 times/);

    const ok = await run([
      {
        op: 'replace',
        path: 'a.js',
        regex: true,
        all: true,
        old: 'const (a\\d?) = (\\d+);',
        new: 'let $1 = $20;',
      },
    ]);
    expect(ok.status).toBe('ok');
    expect(read('a.js')).toBe('let a = 10;\nconst b = 2;\nlet a2 = 10;\n');
  });

  it('pre-validates move -> replace and write -> replace chains in memory', async () => {
    const bad = await run([
      { op: 'move', from: 'dup.js', to: 'moved.js' },
      { op: 'replace', path: 'moved.js', old: 'x', new: 'y' },
    ]);
    expect(bad.status).toBe('plan-failed');
    expect(bad.errors[0].message).toMatch(/occurs 3 times/);
    expect(exists('dup.js')).toBe(true);
    expect(exists('moved.js')).toBe(false);

    const ok = await run([
      { op: 'move', from: 'a.js', to: 'moved.js' },
      { op: 'replace', path: 'moved.js', old: 'const b = 2;', new: 'const b = 99;' },
    ]);
    expect(ok.status).toBe('ok');
    expect(read('moved.js')).toContain('const b = 99;');
  });

  it('supports grep out="files" and out="count"', async () => {
    const filesOut = await run([{ op: 'grep', path: '.', pattern: 'const', out: 'files' }]);
    expect(filesOut.status).toBe('ok');
    expect(filesOut.results[0].result.files.sort()).toEqual(['a.js', 'src/index.js']);

    const countOut = await run([{ op: 'grep', path: '.', pattern: 'const', out: 'count' }]);
    expect(countOut.status).toBe('ok');
    expect(countOut.results[0].result).toMatchObject({ count: 4, filesMatched: 2 });
  });

  it('soft-fails a missing path or out-of-range start line in a multi-read exploration batch', async () => {
    const out = await run([
      { op: 'read', path: 'a.js', lines: [1, 1] },
      { op: 'read', path: 'missing.js' },
      { op: 'read', path: 'a.js', lines: [50, 80] },
    ]);
    expect(out.status).toBe('ok');
    expect(out.results[0]).toMatchObject({ ok: true, result: { content: 'const a = 1;' } });
    expect(out.results[1]).toMatchObject({ ok: false, error: expect.stringMatching(/does not exist/) });
    expect(out.results[2]).toMatchObject({
      ok: true,
      result: { content: '', note: expect.stringMatching(/file has only 4 lines/) },
    });
  });

  it('still hard-fails a missing read when the batch includes a mutating op', async () => {
    const out = await run([
      { op: 'read', path: 'a.js' },
      { op: 'read', path: 'missing.js' },
      { op: 'write', path: 'out.txt', text: 'nope' },
    ]);
    expect(out.status).toBe('plan-failed');
    expect(exists('out.txt')).toBe(false);
  });
});

describe('cross-harness aliases, middle truncation, and replace diff snippets', () => {
  it('normalizes cross-harness field aliases across read, write, replace, grep, and shell', () => {
    expect(normalizeOp({ op: 'read', file_path: 'a.js', offset: 2, limit: 5 }, 0)).toEqual({
      op: 'read',
      path: 'a.js',
      lines: [2, 6],
    });
    expect(normalizeOp({ op: 'write', filePath: 'out.txt', content: 'hello' }, 0)).toEqual({
      op: 'write',
      path: 'out.txt',
      text: 'hello',
    });
    expect(
      normalizeOp(
        {
          op: 'replace',
          file_path: 'a.js',
          old_string: 'const a = 1;',
          new_string: 'const a = 2;',
          replace_all: true,
        },
        0,
      ),
    ).toEqual({
      op: 'replace',
      path: 'a.js',
      old: 'const a = 1;',
      new: 'const a = 2;',
      all: true,
    });
    expect(
      normalizeOp(
        {
          op: 'replace',
          filename: 'a.js',
          edits: [{ oldText: 'const a = 1;', newText: 'const a = 2;' }],
        },
        0,
      ),
    ).toEqual({
      op: 'replace',
      path: 'a.js',
      edits: [{ old: 'const a = 1;', new: 'const a = 2;' }],
    });
    expect(normalizeOp({ op: 'shell', script: 'npm test', workdir: 'src' }, 0)).toEqual({
      op: 'shell',
      cmd: 'npm test',
      cwd: 'src',
    });
    expect(() => normalizeOp({ op: 'write', file_path: 'a.txt' }, 0)).toThrow(
      /missing required field "text".*write takes: path \(required\), text \(required\), overwrite \(optional\)/,
    );
  });

  it('middle-truncates long outputs keeping 1/3 head and 2/3 tail on line boundaries', () => {
    const body = [
      'FIRST_ERROR: missing header foo.h',
      ...Array.from({ length: 400 }, (_, i) => `line ${i + 1}: routine build output padding`),
      'FINAL_TRACEBACK: AssertionError in test_suite',
    ].join('\n');
    const res = truncateMiddle(body, 600, '/tmp/run-1.log');
    expect(res.truncated).toBe(true);
    expect(res.text).toContain('FIRST_ERROR: missing header foo.h');
    expect(res.text).toContain('FINAL_TRACEBACK: AssertionError in test_suite');
    expect(res.text).toMatch(/\[\.\.\. \d+ chars omitted \(lines \d+-\d+ of 402\)\./);
    expect(res.text).toContain('/tmp/run-1.log');
  });

  it('returns a line-numbered context diff snippet on replace and renders it in da_results', async () => {
    const out = await run([
      {
        op: 'replace',
        path: 'a.js',
        old: 'const b = 2;',
        new: 'const b = 42;\nconst c = 99;',
      },
    ]);
    expect(out.status).toBe('ok');
    const rep = out.results[0].result;
    expect(rep.snippet).toContain('  1 | const a = 1;');
    expect(rep.snippet).toContain('- 2 | const b = 2;');
    expect(rep.snippet).toContain('+ 2 | const b = 42;');
    expect(rep.snippet).toContain('+ 3 | const c = 99;');
    expect(rep.snippet).toContain('  4 | const a2 = 1;');

    const formatted = formatResults(out);
    expect(formatted).toContain('[0] replace: a.js replaced (1x, +1 lines)');
    expect(formatted).toContain('- 2 | const b = 2;');
    expect(formatted).toContain('+ 2 | const b = 42;');

    // Distant multi-hunk edits separate chunks with `...` instead of dumping middle lines
    const bigOrig = Array.from({ length: 80 }, (_, i) => `const v${i + 1} = ${i + 1};`).join('\n');
    const bigUpd = bigOrig
      .replace('const v2 = 2;', 'const v2 = 200;')
      .replace('const v78 = 78;', 'const v78 = 780;');
    const multiSnippet = buildEditSnippet(bigOrig, bigUpd);
    expect(multiSnippet).toContain('-  2 | const v2 = 2;');
    expect(multiSnippet).toContain('+  2 | const v2 = 200;');
    expect(multiSnippet).toContain('  ...');
    expect(multiSnippet).toContain('- 78 | const v78 = 78;');
    expect(multiSnippet).toContain('+ 78 | const v78 = 780;');
    expect(multiSnippet).not.toContain('const v40 = 40;');
  });

  it('normalizes cross-harness op aliases and executes session.name ops cleanly', async () => {
    expect(normalizeOp({ op: 'bash', command: 'echo hi' }, 0)).toEqual({
      op: 'shell',
      cmd: 'echo hi',
    });
    expect(normalizeOp({ op: 'read_file', file_path: 'a.js', start_line: 1, end_line: 2 }, 0)).toEqual({
      op: 'read',
      path: 'a.js',
      lines: [1, 2],
    });
    expect(normalizeOp({ op: 'str_replace', file: 'a.js', old_str: 'a', new_str: 'b' }, 0)).toEqual({
      op: 'replace',
      path: 'a.js',
      old: 'a',
      new: 'b',
    });
    expect(normalizeOp({ op: 'ls', dir: 'src' }, 0)).toEqual({
      op: 'list',
      path: 'src',
    });
    expect(normalizeOp({ op: 'session.name', title: 'auth-audit' }, 0)).toEqual({
      op: 'session.name',
      name: 'auth-audit',
    });
    expect(normalizeOp({ 'session.name': 'quick-fix' }, 0)).toEqual({
      op: 'session.name',
      name: 'quick-fix',
    });

    const seenNames = [];
    const out = await run(
      [{ op: 'session.name', name: 'parity-sync' }],
      {
        setSessionName: (nm, meta) => {
          seenNames.push({ nm, meta });
          return { name: nm, tabTitle: nm ? `davai-${nm}` : 'davai' };
        },
      },
    );
    expect(out.status).toBe('ok');
    expect(seenNames).toEqual([{ nm: 'parity-sync', meta: { source: 'agent' } }]);
    expect(out.results[0].result).toEqual({
      name: 'parity-sync',
      tabTitle: 'davai-parity-sync',
    });
    expect(formatResults(out)).toContain('session named "parity-sync" (tab title: davai-parity-sync)');
  });
});
