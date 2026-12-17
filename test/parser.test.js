import { describe, it, expect } from 'vitest';
import { extract, parseDaOps, scanBlocks } from '../src/agent/parser.js';

const fence = (lang, body) => '```' + lang + '\n' + body + '\n```';

describe('scanBlocks', () => {
  it('separates da_ops from artifacts and prose', () => {
    const text = [
      'Here is the plan.',
      fence('da_ops', '{"ops":[{"op":"read","path":"a.js"}]}'),
      'And the result:',
      fence('js', 'const x = 1;'),
    ].join('\n');
    const { blocks, prose } = scanBlocks(text);
    expect(blocks.map((b) => b.kind)).toEqual(['da_ops', 'artifact']);
    expect(blocks[1].lang).toBe('js');
    expect(prose).toContain('Here is the plan.');
    expect(prose).not.toContain('const x = 1');
  });

  it('handles nested fences via longer outer fence', () => {
    const text = '````md\n```js\nnested\n```\n````';
    const { blocks } = scanBlocks(text);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].body).toBe('```js\nnested\n```');
  });

  it('flags an unterminated block', () => {
    const { blocks } = scanBlocks('```da_ops\n{"ops":[]}');
    expect(blocks[0].unterminated).toBe(true);
  });

  it('strips fence indentation from the body', () => {
    const text = '  ```js\n  const x = 1;\n  ```';
    const { blocks } = scanBlocks(text);
    expect(blocks[0].body).toBe('const x = 1;');
  });
});

describe('parseDaOps envelope', () => {
  it('parses the {"ops": [...]} form', () => {
    expect(parseDaOps('{"ops":[{"op":"read","path":"a.js"}]}')).toEqual([
      { op: 'read', path: 'a.js' },
    ]);
  });

  it('accepts a bare array', () => {
    expect(parseDaOps('[{"op":"read","path":"a.js"}]')).toHaveLength(1);
  });

  it('tolerates trailing commas', () => {
    expect(parseDaOps('{"ops":[{"op":"read","path":"a.js"},]}')).toHaveLength(1);
  });

  it('rejects the invalid { [ ... ] } shape from the original spec with a useful message', () => {
    expect(() => parseDaOps('{ [ {"read":"a"} ] }')).toThrow(/not valid JSON/);
  });

  it('rejects an object without ops', () => {
    expect(() => parseDaOps('{"operations":[]}')).toThrow(/must be \{"ops"/);
  });

  it('rejects an empty batch', () => {
    expect(() => parseDaOps('{"ops":[]}')).toThrow(/no operations/);
  });
});

describe('payload blocks', () => {
  it('resolves @refs to verbatim content', () => {
    const body = [
      '{"ops":[{"op":"write","path":"a.py","text":"@1"}]}',
      '--davai:1--',
      'def f(value: str):',
      '    return "ok"',
      '--davai:end--',
    ].join('\n');
    const ops = parseDaOps(body);
    expect(ops[0].text).toBe('def f(value: str):\n    return "ok"');
  });

  it('keeps JSON-significant characters verbatim', () => {
    const body = [
      '{"ops":[{"op":"write","path":"a.json","text":"@p"}]}',
      '--davai:p--',
      '{"nested": "quotes \\"here\\"", "back\\\\slash": true}',
      '--davai:end--',
    ].join('\n');
    const ops = parseDaOps(body);
    expect(ops[0].text).toBe('{"nested": "quotes \\"here\\"", "back\\\\slash": true}');
  });

  it('supports multiple payloads in one block', () => {
    const body = [
      '{"ops":[{"op":"replace","path":"a.js","old":"@1","new":"@2"}]}',
      '--davai:1--',
      'old text',
      '--davai:end--',
      '--davai:2--',
      'new text',
      '--davai:end--',
    ].join('\n');
    const ops = parseDaOps(body);
    expect(ops[0]).toMatchObject({ old: 'old text', new: 'new text' });
  });

  it('errors on a dangling reference', () => {
    const body = '{"ops":[{"op":"write","path":"a","text":"@9"}]}';
    expect(() => parseDaOps(body)).toThrow(/no --davai:9-- block/);
  });

  it('errors on an unreferenced payload', () => {
    const body = [
      '{"ops":[{"op":"read","path":"a"}]}',
      '--davai:1--',
      'orphan',
      '--davai:end--',
    ].join('\n');
    expect(() => parseDaOps(body)).toThrow(/never referenced/);
  });

  it('errors on an unclosed payload', () => {
    const body = ['{"ops":[{"op":"write","path":"a","text":"@1"}]}', '--davai:1--', 'x'].join('\n');
    expect(() => parseDaOps(body)).toThrow(/never closed/);
  });

  it('still accepts strict JSON with escaped newlines', () => {
    const ops = parseDaOps('{"ops":[{"op":"write","path":"a.js","text":"line1\\nline2"}]}');
    expect(ops[0].text).toBe('line1\nline2');
  });

  it('leaves a lone @ or email-like string alone', () => {
    const ops = parseDaOps('{"ops":[{"op":"grep","path":".","pattern":"a@b.com"}]}');
    expect(ops[0].pattern).toBe('a@b.com');
  });
});

describe('extract', () => {
  it('returns null ops when the turn is pure prose', () => {
    const out = extract('All done — the tests pass.');
    expect(out.ops).toBeNull();
    expect(out.parseError).toBeNull();
    expect(out.prose).toContain('All done');
  });

  it('collects artifacts separately from ops', () => {
    const text = [fence('da_ops', '{"ops":[{"op":"read","path":"a"}]}'), fence('py', 'print(1)')].join('\n');
    const out = extract(text);
    expect(out.ops).toHaveLength(1);
    expect(out.artifacts).toHaveLength(1);
    expect(out.artifacts[0].lang).toBe('py');
  });

  it('merges multiple da_ops blocks in one turn', () => {
    const text = [
      fence('da_ops', '{"ops":[{"op":"read","path":"a"}]}'),
      fence('da_ops', '{"ops":[{"op":"read","path":"b"}]}'),
    ].join('\n');
    expect(extract(text).ops).toHaveLength(2);
  });

  it('reports a truncated block as a parse error, not a crash', () => {
    const out = extract('```da_ops\n{"ops":[{"op":"write"');
    expect(out.ops).toBeNull();
    expect(out.parseError).toMatch(/never closed|cut off/);
  });

  // Reflection's Beam leaks its own output-parser scaffolding into the text channel:
  // a `</rfl:parameter>` after the envelope, which also swallows the closing fence.
  // The envelope itself is complete, so the batch must run rather than burn three
  // repair rounds on a tag no op could ever reference.
  it('ignores a stray pseudo-XML tag after the envelope', () => {
    const out = extract(fence('da_ops', '{"ops":[{"op":"read","path":"a.js"}]}\n</rfl:parameter>'));
    expect(out.parseError).toBeNull();
    expect(out.ops).toEqual([{ op: 'read', path: 'a.js' }]);
  });

  it('runs an unclosed block whose envelope is complete, and says it did', () => {
    const out = extract('```da_ops\n{"ops":[{"op":"read","path":"a.js"}]}\n</rfl:parameter>');
    expect(out.ops).toHaveLength(1);
    expect(out.parseError).toBeNull();
    expect(out.recovered).toBe('no closing fence');
  });

  it('still reports a genuinely cut-off block as truncated, not as bad JSON', () => {
    const out = extract('```da_ops\n{"ops":[{"op":"write","path":"a"');
    expect(out.ops).toBeNull();
    expect(out.parseError).toMatch(/cut off/);
  });

  it('leaves a closed, well-formed block unmarked', () => {
    const out = extract(fence('da_ops', '{"ops":[{"op":"read","path":"a"}]}'));
    expect(out.recovered).toBeNull();
  });

  it('surfaces the JSON error message for repair', () => {
    const out = extract(fence('da_ops', '{"ops": [oops]}'));
    expect(out.parseError).toMatch(/not valid JSON/);
  });

  // Gemini 4 thought-boundary leak (`session 169de885f5` / `1104df5220`): the model
  // glued the opening ```da_ops fence onto the end of its prose/thought line without
  // a newline, and payloads inside carried nested ```dr_ops fences.
  it('recovers a da_ops block whose opening fence is glued to the end of a prose line, preserving nested payload fences', () => {
    const turn = [
      ' düşünceler',
      "Let's apply the `da_ops` batch right now so `pyproject.toml` gets written!```da_ops",
      '{"ops": [',
      '  {"op": "replace", "path": "src/davag/agent/prompt.py", "old": "@1", "new": "@2"}',
      ']}',
      '--davai:1--',
      '```dr_ops',
      '{"ops": []}',
      '--davag:1--',
      '--davai:end--',
      '--davai:2--',
      '```dr_ops',
      '{"ops": [{"op": "motion.render_overlay"}]}',
      '--davag:1--',
      '--davai:end--',
      '```',
    ].join('\n');

    const out = extract(turn);
    expect(out.parseError).toBeNull();
    expect(out.recovered).toBe('inline opening fence');
    expect(out.artifacts).toEqual([]);
    expect(out.prose).toContain("Let's apply the `da_ops` batch right now");
    expect(out.prose).not.toContain('```da_ops');
    expect(out.ops).toEqual([
      {
        op: 'replace',
        path: 'src/davag/agent/prompt.py',
        old: '```dr_ops\n{"ops": []}\n--davag:1--',
        new: '```dr_ops\n{"ops": [{"op": "motion.render_overlay"}]}\n--davag:1--',
      },
    ]);
  });

  it('does not treat inline backtick code spans like ```` ```da_ops ```` as an opening fence', () => {
    const proseOnly = 'In markdown, open the block with ```` ```da_ops ```` on its own line.';
    const out = extract(proseOnly);
    expect(out.ops).toBeNull();
    expect(out.artifacts).toEqual([]);
    expect(out.prose).toBe(proseOnly);

    // Even if truncated mid-span before the closing ````, an unclosed 4-backtick span stays prose.
    const truncatedInline = 'In markdown, open the block with ```` ```da_ops';
    expect(extract(truncatedInline).ops).toBeNull();
  });

  it('recovers inline ```da_ops even after a closed ```` ``` ```` span earlier on the same line', () => {
    const turn = [
      'Avoid closing ```` ``` ```` early! Let us run it now!```da_ops',
      '{"ops":[{"op":"read","path":"a.js"}]}',
      '```',
    ].join('\n');
    const out = extract(turn);
    expect(out.parseError).toBeNull();
    expect(out.ops).toEqual([{ op: 'read', path: 'a.js' }]);
    expect(out.artifacts).toEqual([]);
  });

  it('handles CRLF line endings across da_ops fences and payload markers', () => {
    const crlf = [
      'Checking logs.\r',
      '```da_ops\r',
      '{"ops":[{"op":"write","path":"a.txt","text":"@1"}]}\r',
      '--davai:1--\r',
      'hello\r',
      'world\r',
      '--davai:end--\r',
      '```\r',
    ].join('\n');
    const out = extract(crlf);
    expect(out.parseError).toBeNull();
    expect(out.ops).toEqual([{ op: 'write', path: 'a.txt', text: 'hello\nworld' }]);
  });

  it('ignores an empty unterminated trailing fence instead of registering a 0-byte artifact', () => {
    const out = extract('Some prose before a cut-off fence.\n```');
    expect(out.ops).toBeNull();
    expect(out.parseError).toBeNull();
    expect(out.artifacts).toEqual([]);
  });

  it('surfaces a parseError when the entire turn is a bare cut-off opening fence (` ``` `)', () => {
    const out = extract('```');
    expect(out.ops).toBeNull();
    expect(out.artifacts).toEqual([]);
    expect(out.parseError).toMatch(/opening a code fence/);
  });

  it('keeps renderMarkdown and createOpsFilter aligned on inline da_ops fences and nested payload fences', async () => {
    const { renderMarkdown, stripAnsi } = await import('../src/ui/markdown.js');
    const { createOpsFilter } = await import('../src/headless.js');

    const turn = [
      'Writing guide now!```da_ops',
      '{"ops":[{"op":"write","path":"OPD.md","text":"@1"}]}',
      '--davai:1--',
      '# Title',
      '```python',
      '# comment inside payload',
      'x = 1',
      '```',
      '--davai:end--',
      '```Done writing.',
    ].join('\n');

    const rendered = stripAnsi(renderMarkdown(turn, { syntax: false }));
    expect(rendered).toContain('Writing guide now!');
    expect(rendered).toContain('─── da_ops ───');
    expect(rendered).not.toContain('─── ───');
    expect(rendered).toContain('Done writing.');

    let headlessOut = '';
    const filter = createOpsFilter((s) => {
      headlessOut += s;
    });
    filter.write(`${turn}\n`);
    filter.reset();
    expect(headlessOut).toBe('Writing guide now!\nDone writing.\n');
  });

  // gemini-4-hydrogen (`session 00353ba416` turns 19, 24, 25): glued `{% endraw %}` or
  // `phenomenal!` straight onto the closing fence without a newline (` ```{% endraw %} `
  // or ` ```phenomenal! `), and repeated identical `da_ops` blocks when self-correcting
  // inside leaked thoughts.
  it('recovers inline closing fences (` ```{% endraw %} ` / ` ```phenomenal! `) and deduplicates identical repeated da_ops blocks', () => {
    const turn = [
      "Let's run it!```da_ops",
      '{"ops": [',
      '  {"op": "write", "path": "tests/a.py", "overwrite": true, "text": "@1"},',
      '  {"op": "shell", "cmd": "pytest tests/a.py"}',
      ']}',
      '--davai:1--',
      'assert 1 + 1 == 2',
      '--davai:end--',
      '```phenomenal! Wait, let me emit only the clean block!```da_ops',
      '{"ops": [',
      '  {"op": "write", "path": "tests/a.py", "overwrite": true, "text": "@1"},',
      '  {"op": "shell", "cmd": "pytest tests/a.py"}',
      ']}',
      '--davai:1--',
      'assert 1 + 1 == 2',
      '--davai:end--',
      '```{% endraw %}',
      'Oops, ignore that.',
    ].join('\n');

    const out = extract(turn);
    expect(out.parseError).toBeNull();
    expect(out.ops).toEqual([
      { op: 'write', path: 'tests/a.py', overwrite: true, text: 'assert 1 + 1 == 2' },
      { op: 'shell', cmd: 'pytest tests/a.py' },
    ]);
    expect(out.recovered).toContain('inline opening fence');
    expect(out.recovered).toContain('inline closing fence');
    expect(out.recovered).toContain('deduplicated 1 repeated da_ops block(s)');
  });

  it('treats bf_ops and --baffle:ID-- as symmetric aliases while keeping cross-namespace payloads isolated', () => {
    const bfTurn = [
      'Running transactional refactor.',
      '```bf_ops',
      '{"ops": [{"op": "tx", "description": "rename across src", "code": "@1"}]}',
      '--baffle:1--',
      'const doc = "--davai:inner--\\n```da_ops\\n--davai:end--";',
      'return fileset("src/**/*.js").replaceAll("oldFn", "newFn");',
      '--baffle:end--',
      '```',
    ].join('\n');

    const out = extract(bfTurn);
    expect(out.parseError).toBeNull();
    expect(out.artifacts).toHaveLength(0);
    expect(out.ops).toHaveLength(1);
    expect(out.ops[0].op).toBe('tx');
    expect(out.ops[0].code).toContain('--davai:end--');
  });

  it('recovers XML-wrapped <da_ops>...</da_ops> blocks emitted when vendor XML tool tags bleed', () => {
    const xmlTurn = [
      'Inspecting `src/totp.js` (not `<da_ops>` inline).',
      '<da_ops>',
      '{"ops": [',
      '  {"op": "read", "path": "src/totp.js", "lines": [1, 9]},',
      '  {"op": "replace", "path": "src/totp.js", "old": "@1", "new": "@2"}',
      ']}',
      '--davai:1--',
      'const step = 1;',
      '--davai:end--',
      '--davai:2--',
      'const step = 2; // </da_ops> inside payload is preserved',
      '--davai:end--',
      '</da_ops>',
    ].join('\n');

    const out = extract(xmlTurn);
    expect(out.parseError).toBeNull();
    expect(out.recovered).toContain('xml ops wrapper');
    expect(out.ops).toEqual([
      { op: 'read', path: 'src/totp.js', lines: [1, 9] },
      { op: 'replace', path: 'src/totp.js', old: 'const step = 1;', new: 'const step = 2; // </da_ops> inside payload is preserved' },
    ]);
  });
});
