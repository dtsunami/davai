/**
 * Minimal markdown-to-ANSI rendering for streamed assistant text.
 *
 * Deliberately small: a full markdown engine in the hot path costs more than it
 * returns in a terminal. Handles the things models actually emit — fenced code,
 * inline code, bold, headings and list bullets.
 */
import { highlight, supportsLanguage } from 'cli-highlight';
import { hasUnclosedInlineTicks as hasUnclosedTicks } from '../agent/parser.js';
import { glyphs } from './theme.js';

const ESC = '\u001b';
const DIM = `${ESC}[2m`;
const BOLD = `${ESC}[1m`;
const RESET = `${ESC}[0m`;
const CYAN = `${ESC}[36m`;

/**
 * @param {string} text
 * @param {{width?: number, syntax?: boolean}} [opts]
 */
export function renderMarkdown(text, { syntax = true } = {}) {
  if (!text) return '';
  const lines = text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let fenceLang = '';
  let activePayloadNs = null;
  let buffer = [];

  const openFence = (marker, lang) => {
    inFence = true;
    fenceChar = marker[0];
    fenceLen = marker.length;
    fenceLang = lang || '';
    activePayloadNs = null;
    out.push(DIM + '─'.repeat(3) + (fenceLang ? ` ${fenceLang} ` : ' ') + '─'.repeat(3) + RESET);
  };

  const flushFence = () => {
    const code = buffer.join('\n');
    buffer = [];
    const lang = fenceLang;
    inFence = false;
    fenceChar = '';
    fenceLen = 0;
    fenceLang = '';
    activePayloadNs = null;
    if (syntax && lang && supportsLanguage(lang)) {
      try {
        out.push(highlight(code, { language: lang, ignoreIllegals: true }));
        return;
      } catch {
        /* fall through to plain */
      }
    }
    out.push(DIM + code + RESET);
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!inFence) {
      const open = line.match(/^[ \t]*(`{3,}|~{3,})[ \t]*([^\s`]*)[ \t]*$/);
      if (open) {
        openFence(open[1], open[2]);
        continue;
      }
      const inlineOps = line.match(/^(.*\S)[ \t]*(`{3,}|~{3,})[ \t]*(da_ops|bf_ops)[ \t]*$/i);
      if (inlineOps && !hasUnclosedTicks(inlineOps[1])) {
        out.push(inline(inlineOps[1]));
        openFence(inlineOps[2], inlineOps[3]);
        continue;
      }
      out.push(inline(line));
      continue;
    }

    const lowerLang = fenceLang.toLowerCase();
    const isOps = lowerLang === 'da_ops' || lowerLang === 'bf_ops';
    if (isOps) {
      if (!activePayloadNs) {
        const om = line.match(/^--(davai|baffle):([A-Za-z0-9_-]+)--[ \t]*$/);
        if (om && om[2] !== 'end') activePayloadNs = om[1];
      } else if (new RegExp(`^--${activePayloadNs}:end--[ \\t]*$`).test(line)) {
        activePayloadNs = null;
      }
    }

    if (!activePayloadNs) {
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        flushFence();
        continue;
      }
      if (isOps && buffer.length > 0) {
        const inlineClose = line.match(
          new RegExp(`^[ \\t]*(${fenceChar}{${fenceLen},})[ \\t]*(\\S.*)$`),
        );
        if (inlineClose) {
          const prevTrim = buffer[buffer.length - 1].trim();
          if (
            /^--(?:davai|baffle):end--[ \t]*$/.test(prevTrim) ||
            prevTrim.endsWith('}') ||
            prevTrim.endsWith(']')
          ) {
            flushFence();
            lines[idx] = inlineClose[2];
            idx--;
            continue;
          }
        }
      }
    }

    buffer.push(line);
  }

  if (inFence) flushFence();
  return out.join('\n');
}

function inline(line) {
  let s = line;

  // Headings
  const h = s.match(/^(#{1,6})\s+(.*)$/);
  if (h) return BOLD + CYAN + h[2] + RESET;

  // List bullets
  s = s.replace(/^(\s*)[-*]\s+/, (_, indent) => `${indent}${glyphs.bullet} `);

  // Inline code
  s = s.replace(/`([^`]+)`/g, (_, code) => CYAN + code + RESET);

  // Bold
  s = s.replace(/\*\*([^*]+)\*\*/g, (_, t) => BOLD + t + RESET);

  return s;
}

/** Strip ANSI, for width calculations. */
export function stripAnsi(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-9;]*m/g, '');
}
