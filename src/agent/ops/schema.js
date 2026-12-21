/**
 * Per-op shape validation. See PLAN.md §2b for the reference table.
 *
 * Validation is pure: it never touches disk. Anything requiring filesystem state
 * (does the target exist, does `old` match exactly once) belongs in the planner.
 */

export const OPS = {
  read: { mutating: false, required: ['path'], optional: ['lines'] },
  list: { mutating: false, required: ['path'], optional: ['max'] },
  grep: { mutating: false, required: ['path', 'pattern'], optional: ['regex', 'max', 'out'] },
  glob: { mutating: false, required: ['path', 'pattern'], optional: ['max'] },
  write: { mutating: true, required: ['path', 'text'], optional: ['overwrite'] },
  replace: {
    mutating: true,
    required: ['path'],
    optional: ['old', 'new', 'all', 'regex', 'edits'],
  },
  delete: { mutating: true, required: ['path'], optional: ['recursive'] },
  move: { mutating: true, required: ['from', 'to'], optional: ['overwrite'] },
  tx: { mutating: true, required: ['code'], optional: ['description'], codeModeOnly: true },
  shell: { mutating: true, required: ['cmd'], optional: ['cwd'], needsApproval: true },
  'session.name': { mutating: true, required: ['name'], optional: [] },
};

export const OP_NAMES = Object.keys(OPS);

export const OP_ALIASES = {
  bash: 'shell',
  execute_bash: 'shell',
  run_command: 'shell',
  exec_command: 'shell',
  read_file: 'read',
  view_file: 'read',
  write_file: 'write',
  create_file: 'write',
  edit: 'replace',
  edit_file: 'replace',
  str_replace: 'replace',
  replace_in_file: 'replace',
  list_dir: 'list',
  list_directory: 'list',
  ls: 'list',
  name_session: 'session.name',
  rename_session: 'session.name',
};

/**
 * Aliases we accept so a model using the original repl_agent.md spelling or cross-harness
 * habits (Claude Code, Codex, Qwen, Pi, Baffle) works without wasting a repair round-trip.
 */
const FIELD_ALIASES = {
  text: 'pattern', // grep/glob used "text" for the pattern in the original spec
  query: 'pattern',
  command: 'cmd',
  script: 'cmd',
  src: 'from',
  source: 'from',
  dest: 'to',
  destination: 'to',
  title: 'name',
  file_path: 'path',
  filePath: 'path',
  filename: 'path',
  file: 'path',
  absolute_path: 'path',
  directory: 'path',
  dir: 'path',
  content: 'text',
  contents: 'text',
  data: 'text',
  old_string: 'old',
  old_str: 'old',
  oldText: 'old',
  old_text: 'old',
  new_string: 'new',
  new_str: 'new',
  newText: 'new',
  new_text: 'new',
  replace_all: 'all',
  replaceAll: 'all',
  limit: 'max',
  max_results: 'max',
  workdir: 'cwd',
};

const HUNK_ALIASES = {
  old_string: 'old',
  old_str: 'old',
  oldText: 'old',
  old_text: 'old',
  new_string: 'new',
  new_str: 'new',
  newText: 'new',
  new_text: 'new',
  replace_all: 'all',
  replaceAll: 'all',
};

export class OpError extends Error {
  constructor(index, message) {
    super(message);
    this.name = 'OpError';
    this.index = index;
  }
}

/**
 * Normalize one raw op object: resolve the `{"op": ...}` form and the original
 * `{"read": "path"}` shorthand from repl_agent.md, apply field aliases.
 * @returns {{op: string, [k: string]: any}}
 */
export function normalizeOp(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OpError(index, 'each op must be a JSON object');
  }

  let op = typeof raw.op === 'string' ? raw.op.trim() : raw.op;
  if (typeof op === 'string' && !OPS[op] && OP_ALIASES[op.toLowerCase()]) {
    op = OP_ALIASES[op.toLowerCase()];
  }
  let rest = { ...raw };
  delete rest.op;

  // Shorthand: {"read": "/path", "lines": [1,20]} -> {op:"read", path:"/path", ...}
  if (!op) {
    const key =
      OP_NAMES.find((n) => n in raw) ||
      Object.keys(raw).find((k) => OP_ALIASES[k.toLowerCase()]);
    if (!key) {
      throw new OpError(
        index,
        `no recognized op. Expected an "op" field, one of: ${OP_NAMES.join(', ')}`,
      );
    }
    op = OPS[key] ? key : OP_ALIASES[key.toLowerCase()];
    rest = { ...raw };
    delete rest[key];
    const primary =
      op === 'move'
        ? 'from'
        : op === 'shell'
          ? 'cmd'
          : op === 'tx'
            ? 'code'
            : op === 'session.name'
              ? 'name'
              : 'path';
    rest[primary] = raw[key];
  }

  if (!OPS[op]) {
    throw new OpError(index, `unknown op "${op}". Expected one of: ${OP_NAMES.join(', ')}`);
  }

  const spec = OPS[op];
  const allowed = new Set([...spec.required, ...spec.optional]);
  const out = { op };

  const expectedSignature = [
    ...spec.required.map((f) => `${f} (required)`),
    ...spec.optional.map((f) => `${f} (optional)`),
  ].join(', ');

  // Support offset/limit or start_line/end_line pairs on `read` when `lines` is omitted.
  if (
    op === 'read' &&
    rest.lines === undefined &&
    (rest.offset !== undefined ||
      rest.start_line !== undefined ||
      rest.end_line !== undefined ||
      rest.limit !== undefined ||
      rest.max_lines !== undefined)
  ) {
    const startRaw = rest.offset ?? rest.start_line ?? 1;
    const start = typeof startRaw === 'string' && /^\d+$/.test(startRaw) ? Number(startRaw) : startRaw;
    const endRaw = rest.end_line;
    const limRaw = rest.limit ?? rest.max_lines;
    const lim = typeof limRaw === 'string' && /^\d+$/.test(limRaw) ? Number(limRaw) : limRaw;
    const end =
      endRaw !== undefined
        ? typeof endRaw === 'string' && /^\d+$/.test(endRaw)
          ? Number(endRaw)
          : endRaw
        : Number.isInteger(start) && Number.isInteger(lim) && lim > 0
          ? start + lim - 1
          : Number.isInteger(start)
            ? start + 1999
            : undefined;
    if (start !== undefined && end !== undefined) {
      rest.lines = [start, end];
      delete rest.offset;
      delete rest.start_line;
      delete rest.end_line;
      delete rest.limit;
      delete rest.max_lines;
    }
  }

  for (const [k, v] of Object.entries(rest)) {
    const mapped = !allowed.has(k) && FIELD_ALIASES[k] && allowed.has(FIELD_ALIASES[k]) ? FIELD_ALIASES[k] : k;
    if (!allowed.has(mapped)) {
      throw new OpError(
        index,
        `op "${op}" has no field "${k}". ${op} takes: ${expectedSignature} (allowed: ${[...allowed].join(', ')})`,
      );
    }
    // Canonical field takes precedence if both canonical and alias were supplied.
    if (mapped !== k && rest[mapped] !== undefined) continue;
    out[mapped] = v;
  }

  if (op === 'replace' && Array.isArray(out.edits)) {
    out.edits = out.edits.map((h) => {
      if (!h || typeof h !== 'object' || Array.isArray(h)) return h;
      const nh = {};
      for (const [hk, hv] of Object.entries(h)) {
        const target =
          !['old', 'new', 'all', 'regex'].includes(hk) && HUNK_ALIASES[hk] ? HUNK_ALIASES[hk] : hk;
        if (target !== hk && h[target] !== undefined) continue;
        nh[target] = hv;
      }
      return nh;
    });
  }

  for (const req of spec.required) {
    if (out[req] === undefined || out[req] === null) {
      throw new OpError(
        index,
        `op "${op}" is missing required field "${req}". ${op} takes: ${expectedSignature}`,
      );
    }
  }

  validateTypes(out, index);
  return out;
}

function str(v) {
  return typeof v === 'string';
}

function validateTypes(o, index) {
  const bad = (msg) => {
    throw new OpError(index, `op "${o.op}": ${msg}`);
  };

  for (const f of [
    'path',
    'from',
    'to',
    'cmd',
    'pattern',
    'text',
    'old',
    'new',
    'cwd',
    'code',
    'description',
    'name',
  ]) {
    if (o[f] !== undefined && !str(o[f])) bad(`"${f}" must be a string`);
  }
  if (o.op === 'tx' && !o.code.trim()) bad('"code" must not be empty');
  for (const f of ['overwrite', 'all', 'regex', 'recursive']) {
    if (o[f] !== undefined && typeof o[f] !== 'boolean') bad(`"${f}" must be a boolean`);
  }
  if (o.max !== undefined && (!Number.isInteger(o.max) || o.max <= 0)) {
    bad('"max" must be a positive integer');
  }
  if (o.lines !== undefined) {
    if (
      !Array.isArray(o.lines) ||
      o.lines.length !== 2 ||
      !o.lines.every((n) => Number.isInteger(n) && n > 0)
    ) {
      bad('"lines" must be [min, max], 1-indexed and inclusive');
    }
    if (o.lines[0] > o.lines[1]) bad('"lines" min must be <= max');
  }
  if (o.out !== undefined && !['lines', 'files', 'count'].includes(o.out)) {
    bad('"out" must be "lines", "files", or "count"');
  }
  if (o.op === 'replace') {
    const hasEdits = o.edits !== undefined;
    const hasSingle = o.old !== undefined || o.new !== undefined;
    if (hasEdits && hasSingle) {
      bad('specify either "old"/"new" or "edits", not both');
    }
    if (!hasEdits) {
      if (o.old === undefined || o.old === null) {
        bad('missing required field "old" (or "edits"). replace takes: path (required), old + new or edits (required), all (optional), regex (optional)');
      }
      if (o.new === undefined || o.new === null) {
        bad('missing required field "new" (or "edits"). replace takes: path (required), old + new or edits (required), all (optional), regex (optional)');
      }
      if (o.old === '') bad('"old" must not be empty');
    } else {
      if (!Array.isArray(o.edits) || o.edits.length === 0) {
        bad('"edits" must be a non-empty array of {"old", "new"} hunks');
      }
      o.edits.forEach((h, hi) => {
        if (!h || typeof h !== 'object' || Array.isArray(h)) {
          bad(`edits[${hi}] must be an object`);
        }
        for (const k of Object.keys(h)) {
          if (!['old', 'new', 'all', 'regex'].includes(k)) {
            bad(`edits[${hi}] has unknown field "${k}". Allowed: old, new, all, regex`);
          }
        }
        if (!str(h.old) || h.old === '') bad(`edits[${hi}].old must be a non-empty string`);
        if (!str(h.new)) bad(`edits[${hi}].new must be a string`);
        if (h.all !== undefined && typeof h.all !== 'boolean') {
          bad(`edits[${hi}].all must be a boolean`);
        }
        if (h.regex !== undefined && typeof h.regex !== 'boolean') {
          bad(`edits[${hi}].regex must be a boolean`);
        }
      });
    }
  }
  if (o.op === 'move' && o.from === o.to) bad('"from" and "to" are the same path');
}

/**
 * Normalize a whole batch.
 * @returns {{ops: object[], errors: {index: number, message: string}[]}}
 */
export function normalizeBatch(rawOps) {
  const ops = [];
  const errors = [];
  rawOps.forEach((raw, i) => {
    try {
      ops.push(normalizeOp(raw, i));
    } catch (err) {
      errors.push({ index: i, message: err.message });
    }
  });
  return { ops, errors };
}
