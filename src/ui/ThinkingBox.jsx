import React from 'react';
import { Box, Text } from 'ink';
import { colors, glyphs, bar, formatTokens } from './theme.js';
import { formatThinkBudget } from './budgets.js';

/** Visual lines of reasoning kept on screen. The tail is what matters, not the head. */
const MAX_LINES = 6;

/**
 * Transient reasoning panel with live Thinking vs Output budget gauge and 1-key controls.
 */
export function ThinkingBox({ text, width, thoughtChars = 0, thinkBudget = null, maxTokens = null }) {
  const inner = Math.max(16, width - 6);
  const lines = wrapTail(text, inner, MAX_LINES);
  if (!lines.length) return null;

  const estToks = Math.max(1, Math.ceil((thoughtChars || text.length) / 3.8));
  const hasCap = typeof thinkBudget === 'number' && thinkBudget > 0;
  const ratio = hasCap ? Math.min(1, estToks / thinkBudget) : Math.min(1, estToks / 4096);
  const gaugeColor = hasCap
    ? ratio >= 0.85
      ? colors.op
      : ratio >= 0.65
        ? colors.warn
        : colors.accent
    : colors.dim;
  const thinkLabel = formatThinkBudget(thinkBudget);
  const outLabel = maxTokens ? formatTokens(maxTokens) : null;
  const compact = width < 96;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={hasCap && ratio >= 0.85 ? colors.op : colors.dim}
      paddingX={1}
      marginLeft={1}
      width={Math.max(20, width - 2)}
    >
      <Text wrap="truncate-end">
        <Text color={colors.accent} bold>
          thinking
        </Text>
        <Text color={gaugeColor}> {bar(ratio, compact ? 5 : 8)} </Text>
        <Text color={colors.dim}>
          ~{formatTokens(estToks)}/{thinkLabel} tok
          {outLabel ? ` ${glyphs.bullet} out:${outLabel}` : ''}
        </Text>
        {!compact ? (
          <Text color={colors.dim}>
            {'  '}[ctrl+o / alt+a act now {glyphs.bullet} wheel/alt+↑↓ think± {glyphs.bullet} enter steer-now]
          </Text>
        ) : (
          <Text color={colors.dim}> [ctrl+o act]</Text>
        )}
      </Text>
      {lines.map((line, i) => (
        <Text key={i} color={colors.dim} wrap="truncate-end">
          {line}
        </Text>
      ))}
    </Box>
  );
}

/**
 * Soft-wrap to `width` and keep the last `maxLines`.
 *
 * Wrapping here rather than letting Ink do it is deliberate: Ink would wrap the whole
 * buffer and then the box would grow without bound, which pushes the composer off
 * screen on a long reasoning pass.
 */
export function wrapTail(text, width, maxLines) {
  const raw = String(text || '');
  if (!raw) return [];
  // Bound work to O(maxLines * width) instead of re-splitting a 100 KB+ CoT buffer at 30fps!
  const charCap = Math.max(4096, width * maxLines * 8);
  const bounded = raw.length > charCap ? raw.slice(-charCap) : raw;
  const paragraphs = bounded.split('\n').slice(-(maxLines * 6));
  const out = [];
  for (const paragraph of paragraphs) {
    if (!paragraph.trim()) continue;
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      if (!line.length) line = word;
      else if (line.length + 1 + word.length <= width) line += ` ${word}`;
      else {
        out.push(line);
        line = word;
      }
    }
    if (line.length) out.push(line);
  }
  return out.slice(-maxLines);
}
