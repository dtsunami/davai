import React from 'react';
import { Box, Text } from 'ink';
import path from 'node:path';
import { colors, glyphs, bar, usageColor, formatCost, formatTokens } from './theme.js';
import { renderSparkline } from './throughput.js';
import { formatThinkBudget } from './budgets.js';

export function StatusBar({
  cfg,
  ledger,
  stats,
  throughput,
  bridgeLink,
  sessionName,
  tabTitle,
  width,
  exitArmed,
  budgetFlash,
}) {
  const bridgeSt = bridgeLink?.status ? bridgeLink.status() : null;
  const bridgeHw = bridgeLink?.lastHw || null;
  const tokens = ledger.tokens;
  const pct = Math.min(100, (tokens / ledger.limit) * 100);
  const dir = path.basename(cfg.cwd) || cfg.cwd;
  const compact = width < 100;

  const snap = throughput ? throughput.snapshot(Date.now(), { seriesPoints: 10 }) : null;
  const tpsVal = snap ? (snap.active ? snap.currentTps : snap.avgTps) : 0;
  const sparkWidth = compact || cfg.codeMode || cfg.yolo || sessionName ? 6 : 10;
  const spark = snap && snap.series.length ? renderSparkline(snap.series, { width: sparkWidth }) : '';

  return (
    <Box width={width} paddingX={1} marginTop={1} flexDirection="column">
      {/* Nested inside a single <Text wrap="truncate-end"> rather than sibling <Text>
          children of a flex-row <Box>: when `· tx` + context + cost + tok/s exceeded
          `width`, Yoga flex-shrank each sibling <Text> into 1-6 char vertical columns. */}
      <Text wrap="truncate-end">
        <Text color={colors.dim}>{dir}</Text>
        {sessionName ? (
          <>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={colors.accent} bold>
              {tabTitle || `davai-${sessionName}`}
            </Text>
          </>
        ) : null}
        {bridgeSt ? (
          <>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={bridgeSt.state === 'ready' ? colors.ok : colors.warn}>
              {(bridgeSt.gpu || 'modal').toLowerCase()}
            </Text>
            {!compact && bridgeHw && bridgeHw.kvUsagePct != null ? (
              <Text color={colors.dim}> kv:{Math.round(bridgeHw.kvUsagePct)}%</Text>
            ) : null}
          </>
        ) : null}
        {cfg.codeMode ? (
          <>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={colors.op}>tx</Text>
          </>
        ) : null}
        {cfg.yolo ? (
          <>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={colors.err}>yolo</Text>
          </>
        ) : null}
        <Text color={colors.dim}> {glyphs.bullet} </Text>
        <Text color={colors.accent}>{cfg.model.id}</Text>
        {cfg.model.effort ? <Text color={colors.dim}>/{cfg.effort}</Text> : null}
        {!compact || budgetFlash || cfg.thinkBudget !== null ? (
          <>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text
              color={
                budgetFlash === 'think'
                  ? colors.accent
                  : cfg.thinkBudget === 0
                    ? colors.warn
                    : colors.dim
              }
            >
              think:{formatThinkBudget(cfg.thinkBudget)}
            </Text>
            {cfg.maxTokens ? (
              <Text color={budgetFlash === 'out' ? colors.accent : colors.dim}>
                {' '}
                out:{formatTokens(cfg.maxTokens)}
              </Text>
            ) : null}
          </>
        ) : null}
        <Text color={colors.dim}> {glyphs.bullet} </Text>
        <Text color={usageColor(pct)}>
          {bar(tokens / ledger.limit, compact ? 6 : 10)} {pct.toFixed(0)}%
        </Text>
        <Text color={colors.dim}>
          {' '}
          {formatTokens(tokens)}/{formatTokens(ledger.limit)}
        </Text>
        {!compact ? (
          <>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={colors.dim}>
              {stats.turns || 0}t {stats.ops || 0}ops
            </Text>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={colors.dim}>{formatCost(stats.cost, stats.costUnknown, stats.costEstimated)}</Text>
          </>
        ) : null}
        {/* The rate is deliberately not behind the `compact` cut. A narrow terminal — an
            80-column ssh session, which is the common case on a Pi — is exactly where
            watching the rate matters most, and gating it on width made the feature
            invisible on the machines that need it. */}
        {tpsVal > 0 ? (
          <>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={snap?.active ? colors.accent : colors.dim}>
              {tpsVal.toFixed(0)} tok/s{spark ? ` ${spark}` : ''}
            </Text>
          </>
        ) : null}
      </Text>
      {exitArmed ? (
        <Text color={colors.warn}>{glyphs.warn} press ctrl+c again to exit</Text>
      ) : null}
    </Box>
  );
}
