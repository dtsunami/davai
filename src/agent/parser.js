/**
 * Fenced-block scanner. Separates da_ops blocks (actions) from every other fenced
 * block (artifacts, req 7).
 *
 * The da_ops payload convention (PLAN.md §2a): a JSON envelope whose string values
 * may reference out-of-band payload blocks, so multi-line code never has to be
 * JSON-escaped.
 *
 *   {"ops": [{"op":"write","path":"a.js","text":"@1"}]}
 *   --davai:1--
 *   verbatim content, nothing escaped
 *   --davai:end--
 *
 * Strict JSON with escaped newlines is also accepted, so a model that ignores the
 * convention still works.
 */

const FENCE = /^([ \t]*)(`{3,}|~{3,})[ \t]*([^\s`]*)[ \t]*\r?$/;
/**
 * Inline `da_ops` fence glued onto the end of a prose/thought line without a newline —
 * e.g. `Let's apply this batch now!```da_ops`. Gemini 4 emits this when a leaked thought
 * boundary abuts the opening fence (`session 169de885f5` / `1104df5220`). Guarded against
 * inline markdown (` ```` ```da_ops ```` `) by checking both trailing backticks and
 * unclosed CommonMark backtick spans in the prefix.
 */
const INLINE_DA_OPS_FENCE = /^(.*\S)[ \t]*(`{3,}|~{3,})[ \t]*(da_ops|bf_ops)[ \t]*\r?$/i;
const XML_OPS_OPEN = /^[ \t]*<(da_ops|bf_ops)>[ \t]*\r?$/i;
const PAYLOAD_OPEN = /^[ \t]*--(davai|baffle):([A-Za-z0-9_.-]+)--[ \t]*\r?$/;
const payloadCloseFor = (ns) => new RegExp(`^[ \\t]*--${ns}:end--[ \\t]*\\r?$`);

export function hasUnclosedInlineTicks(prefix) {
  let openLen = 0;
  for (let i = 0; i < prefix.length; ) {
    if (prefix[i] !== '`') {
      i++;
      continue;
    }
    let k = 1;
    while (i + k < prefix.length && prefix[i + k] === '`') k++;
    if (openLen === 0) openLen = k;
    else if (k === openLen) openLen = 0;
    i += k;
  }
  return openLen > 0;
}

/**
 * @typedef {object} Block
 * @property {'da_ops'|'artifact'} kind
 * @property {string} lang
 * @property {string} body
 * @property {number} start  line index in the source
 * @property {boolean} [unterminated]
 * @property {boolean} [inlineFence]
 * @property {boolean} [inlineCloseFence]
 */

/**
 * Split raw assistant text into fenced blocks and the prose around them.
 * @param {string} text
 * @returns {{blocks: Block[], prose: string}}
 */
export function scanBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  const prose = [];

  let i = 0;
  while (i < lines.length) {
    let m = lines[i].match(FENCE);
    let inlineFence = false;
    if (!m) {
      const inline = lines[i].match(INLINE_DA_OPS_FENCE);
      if (inline && !hasUnclosedInlineTicks(inline[1])) {
        prose.push(inline[1]);
        m = [lines[i], '', inline[2], inline[3]];
        inlineFence = true;
      } else if (XML_OPS_OPEN.test(lines[i])) {
        const xmlTag = lines[i].match(XML_OPS_OPEN)[1].toLowerCase();
        const xmlClose = new RegExp(`^[ \\t]*<\\/${xmlTag}>[ \\t]*\\r?$`, 'i');
        const start = i;
        const body = [];
        i++;
        let closed = false;
        let activePayloadNs = null;
        while (i < lines.length) {
          const rawLine = lines[i].replace(/\r$/, '');
          if (!activePayloadNs) {
            const om = rawLine.match(PAYLOAD_OPEN);
            if (om && om[2] !== 'end') activePayloadNs = om[1];
          } else if (payloadCloseFor(activePayloadNs).test(rawLine)) {
            activePayloadNs = null;
          }
          if (!activePayloadNs && xmlClose.test(rawLine)) {
            closed = true;
            i++;
            break;
          }
          body.push(rawLine);
          i++;
        }
        blocks.push({
          kind: 'da_ops',
          lang: xmlTag,
          body: body.join('\n'),
          start,
          unterminated: !closed,
          xmlFence: true,
        });
        continue;
      } else {
        prose.push(lines[i]);
        i++;
        continue;
      }
    }
    const [, indent, fence, lang] = m;
    const closer = new RegExp(`^[ \\t]*${fence[0]}{${fence.length},}[ \\t]*\\r?$`);
    const inlineOpsCloser = new RegExp(
      `^[ \\t]*(${fence[0]}{${fence.length},})[ \\t]*(\\S.*?)\\r?$`,
    );
    const lowerLang = lang.toLowerCase();
    const isOps = lowerLang === 'da_ops' || lowerLang === 'bf_ops';
    const start = i;
    const body = [];
    i++;
    let closed = false;
    let inlineCloseFence = false;
    // Payload blocks are verbatim by definition, so a ``` inside one is content, not
    // the end of the da_ops block. Track which alias namespace (`davai` vs `baffle`)
    // opened the block so editing a file containing the sibling namespace's `:end--`
    // never closes the outer payload prematurely.
    let activePayloadNs = null;
    while (i < lines.length) {
      const rawLine = lines[i].replace(/\r$/, '');
      const line = rawLine.startsWith(indent) ? rawLine.slice(indent.length) : rawLine;
      if (isOps) {
        if (!activePayloadNs) {
          const om = line.match(PAYLOAD_OPEN);
          if (om && om[2] !== 'end') activePayloadNs = om[1];
        } else if (payloadCloseFor(activePayloadNs).test(line)) {
          activePayloadNs = null;
        }
      }
      if (!activePayloadNs && closer.test(lines[i])) {
        closed = true;
        i++;
        break;
      }
      // When a model glues trailing text or template scaffolding straight onto the
      // closing fence of a `da_ops` block without a newline (` ```{% endraw %} ` or
      // ` ```phenomenal! `), recognize the close once the block has a complete envelope
      // or closed payload, and feed the trailing text back to the outer prose scanner.
      if (isOps && !activePayloadNs && body.length > 0) {
        const inlineClose = lines[i].match(inlineOpsCloser);
        if (inlineClose) {
          const prevTrim = body[body.length - 1].trim();
          if (
            /^--(?:davai|baffle):end--$/.test(prevTrim) ||
            prevTrim.endsWith('}') ||
            prevTrim.endsWith(']')
          ) {
            closed = true;
            inlineCloseFence = true;
            lines[i] = inlineClose[2];
            break;
          }
        }
      }
      body.push(line);
      i++;
    }
    const kind = isOps ? 'da_ops' : 'artifact';
    blocks.push({
      kind,
      lang: lang || 'text',
      body: body.join('\n'),
      start,
      unterminated: !closed,
      ...(inlineFence ? { inlineFence: true } : {}),
      ...(inlineCloseFence ? { inlineCloseFence: true } : {}),
    });
  }

  return { blocks, prose: prose.join('\n').trim() };
}

export class ParseError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'ParseError';
    this.detail = detail;
  }
}

/**
 * Split a da_ops block body into its JSON envelope and its payload sections.
 */
function splitPayloads(body) {
  const lines = body.split('\n');
  const envelope = [];
  const payloads = new Map();

  let i = 0;
  while (i < lines.length) {
    const open = lines[i].match(PAYLOAD_OPEN);
    if (!open || open[2] === 'end') {
      envelope.push(lines[i]);
      i++;
      continue;
    }
    const ns = open[1];
    const id = open[2];
    const closeRe = payloadCloseFor(ns);
    const content = [];
    i++;
    let closed = false;
    while (i < lines.length) {
      if (closeRe.test(lines[i])) {
        closed = true;
        i++;
        break;
      }
      content.push(lines[i]);
      i++;
    }
    if (!closed) {
      throw new ParseError(
        `payload block --${ns}:${id}-- is never closed with --${ns}:end--`,
      );
    }
    payloads.set(id, content.join('\n'));
  }

  return { envelope: envelope.join('\n').trim(), payloads };
}

/** Tolerant JSON parse: strips trailing commas and // comments before giving up. */
function parseEnvelope(text) {
  try {
    return JSON.parse(text);
  } catch (first) {
    const relaxed = text
      // A lone pseudo-XML tag on its own line. Some models leak their own output
      // parser's scaffolding into the text channel — Beam emits `</rfl:parameter>`
      // after the envelope — and an envelope is not worth discarding over a stray tag
      // no op could ever reference. Only in the relaxed pass, so valid JSON is untouched.
      .replace(/^[ \t]*<\/?[A-Za-z][A-Za-z0-9_.:-]*(?:[ \t][^\n<>]*)?\/?>[ \t]*$/gm, '')
      .replace(/^\s*```[a-z_]*\s*$/gim, '')
      .replace(/\/\/[^\n"]*$/gm, '')
      .replace(/,(\s*[}\]])/g, '$1');
    try {
      return JSON.parse(relaxed);
    } catch {
      throw new ParseError(`da_ops envelope is not valid JSON: ${first.message}`);
    }
  }
}

/** Resolve "@1" style references against the payload map, recursively over the op. */
function resolveRefs(value, payloads, seen) {
  if (typeof value === 'string') {
    if (value.startsWith('@vault:') || value.startsWith('@sym:')) {
      return value;
    }
    const m = value.match(/^@([A-Za-z0-9_.-]+)$/);
    if (m) {
      const id = m[1];
      if (!payloads.has(id)) {
        if (!id.includes('.') || payloads.size > 0 || /^\d/.test(id)) {
          throw new ParseError(
            `op references payload "@${id}" but no --davai:${id}-- block is present`,
          );
        }
        return value;
      }
      seen.add(id);
      return payloads.get(id);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, payloads, seen));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, resolveRefs(v, payloads, seen)]),
    );
  }
  return value;
}

/**
 * Parse one da_ops block body into raw op objects.
 * @returns {object[]}
 */
export function parseDaOps(body) {
  const { envelope, payloads } = splitPayloads(body);
  if (!envelope) throw new ParseError('da_ops block is empty');

  const parsed = parseEnvelope(envelope);

  let rawOps;
  if (Array.isArray(parsed)) {
    rawOps = parsed; // bare array is accepted
  } else if (parsed && Array.isArray(parsed.ops)) {
    rawOps = parsed.ops;
  } else if (parsed && typeof parsed === 'object') {
    throw new ParseError(
      'da_ops envelope must be {"ops": [...]} or a bare [...] array' +
        (Object.keys(parsed).length
          ? `; found keys: ${Object.keys(parsed).join(', ')}`
          : ''),
    );
  } else {
    throw new ParseError('da_ops envelope must be a JSON object or array');
  }

  if (!rawOps.length) throw new ParseError('da_ops contains no operations');

  const seen = new Set();
  const resolved = rawOps.map((o) => resolveRefs(o, payloads, seen));

  const unused = [...payloads.keys()].filter((k) => !seen.has(k));
  if (unused.length) {
    throw new ParseError(
      `payload block(s) --davai:${unused.join('--, --davai:')}-- are never referenced. ` +
        `Reference one with "@${unused[0]}" as a field value.`,
    );
  }

  const IDEMPOTENT_READ_OPS = new Set(['read', 'list', 'grep', 'glob']);
  const dedupedResolved = [];
  for (const opObj of resolved) {
    const prev = dedupedResolved[dedupedResolved.length - 1];
    if (
      prev &&
      opObj &&
      IDEMPOTENT_READ_OPS.has(opObj.op) &&
      JSON.stringify(prev) === JSON.stringify(opObj)
    ) {
      continue;
    }
    dedupedResolved.push(opObj);
  }
  return dedupedResolved;
}

/**
 * Full extraction from an assistant turn.
 * @returns {{ops: object[]|null, parseError: string|null, artifacts: Block[], prose: string,
 *   recovered: string|null}}
 */
export function extract(text) {
  const { blocks, prose } = scanBlocks(text);
  const allOpBlocks = blocks.filter((b) => b.kind === 'da_ops');
  const abortedCount = allOpBlocks.filter((b) => b.body.includes('// [aborted: repeated op]')).length;
  const opBlocks = allOpBlocks.filter((b) => !b.body.includes('// [aborted: repeated op]'));
  const artifacts = blocks.filter((b) => b.kind === 'artifact' && !(b.unterminated && !b.body.trim()));

  if (!opBlocks.length) {
    if (abortedCount > 0) {
      return { ops: null, parseError: null, artifacts, prose, recovered: 'aborted repeated-op block' };
    }
    // A turn whose ENTIRE output is a bare/unterminated opening code fence (` ``` `) with
    // zero prose and zero artifacts was truncated right at the fence token (e.g. session
    // 421f60bc7f turns 7-9). Surface it as a truncated-fence parseError so the harness
    // asks for a clean re-emission instead of misreporting "said it would act".
    if (
      !prose &&
      !artifacts.length &&
      blocks.length > 0 &&
      blocks.every((b) => b.unterminated && !b.body.trim())
    ) {
      return {
        ops: null,
        parseError:
          'response ended right after opening a code fence (` ``` `) with no body — ' +
          'emit a complete `da_ops` block or write your plain prose conclusion.',
        artifacts,
        prose,
        recovered: null,
      };
    }
    return { ops: null, parseError: null, artifacts, prose, recovered: null };
  }

  // An unclosed fence is *usually* a cut-off response, but it is not proof of one. A
  // model whose own output parser leaks — Beam ends a batch with `</rfl:parameter>` and
  // swallows the closing fence with it — sends a complete envelope and no ```. Parsing
  // first and judging afterwards costs nothing on the truncated path and is the
  // difference between a batch that runs and three repair rounds that end the request.
  //
  // More than one block per turn is a protocol violation, but merging them is the
  // charitable read and keeps the session moving.
  const validBlocks = [];
  let firstErr = null;
  for (const b of opBlocks) {
    try {
      validBlocks.push({ block: b, ops: parseDaOps(b.body) });
    } catch (err) {
      if (!firstErr) firstErr = err;
    }
  }

  if (!validBlocks.length) {
    const cut = opBlocks.some((b) => b.unterminated);
    return {
      ops: null,
      parseError: cut
        ? 'a da_ops block was never closed — the response was probably cut off. ' +
          'Resend the complete block.'
        : firstErr?.message || 'invalid da_ops block',
      artifacts,
      prose,
      recovered: null,
    };
  }

  // Deduplicate exact-identical consecutive `da_ops` blocks in the same turn (e.g. when
  // leaked reasoning drafts a batch and then re-emits the exact same batch at the end),
  // while still merging genuinely distinct blocks if a model splits ops across two.
  const dedupedBlocks = [];
  for (const vb of validBlocks) {
    const prev = dedupedBlocks[dedupedBlocks.length - 1];
    if (prev && prev.block.body.trim() === vb.block.body.trim()) continue;
    dedupedBlocks.push(vb);
  }
  const finalOps = [];
  for (const vb of dedupedBlocks) finalOps.push(...vb.ops);

  const reasons = [];
  if (abortedCount > 0) reasons.push('restarted after aborted repeated-op block');
  if (firstErr && validBlocks.length > 0) reasons.push('discarded malformed earlier da_ops block');
  if (dedupedBlocks.some((vb) => vb.block.xmlFence)) reasons.push('xml ops wrapper');
  if (dedupedBlocks.some((vb) => vb.block.inlineFence)) reasons.push('inline opening fence');
  if (dedupedBlocks.some((vb) => vb.block.inlineCloseFence)) reasons.push('inline closing fence');
  if (dedupedBlocks.some((vb) => vb.block.unterminated)) reasons.push('no closing fence');
  if (dedupedBlocks.length < validBlocks.length) {
    reasons.push(
      `deduplicated ${validBlocks.length - dedupedBlocks.length} repeated da_ops block(s)`,
    );
  }

  return {
    ops: finalOps,
    parseError: null,
    artifacts,
    prose,
    recovered: reasons.length ? reasons.join(', ') : null,
  };
}
