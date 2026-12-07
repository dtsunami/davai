import React, { useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { colors, glyphs, formatTokens, truncateInline } from './theme.js';

/**
 * Combined Single-Terminal Baffle E2EE Modal Bridge HUD & Log Pane (`ctrl+b` or `/bridge`).
 *
 * When `baffle serve` runs embedded inside `davai` (single Ink terminal), this pane shows:
 *   - Modal GPU preset, TP degree, SM arch, active model + LoRA/merged checkpoint, X25519 key fingerprint
 *   - Live decrypted E2EE hardware telemetry (`SM%`, `HBM%`, `VRAM GiB`, `Power W`, `KV%`, `Prefix Hit%`, `Reqs`)
 *   - Recent Modal / vLLM worker log tail without needing a second terminal window!
 */
export function BridgePane({ bridgeLink, width, rows = 30, onClose, push }) {
  const [, setTick] = useState(0);
  const [sampling, setSampling] = useState(false);

  useEffect(() => {
    if (!bridgeLink?.subscribe) return undefined;
    return bridgeLink.subscribe(() => setTick((t) => t + 1));
  }, [bridgeLink]);

  // Poll hardware telemetry once on open and every 4s while the pane is open.
  useEffect(() => {
    if (!bridgeLink?.sampleTelemetry) return undefined;
    let alive = true;
    const poll = async () => {
      setSampling(true);
      try {
        await bridgeLink.sampleTelemetry();
      } catch {
        /* non-fatal */
      } finally {
        if (alive) setSampling(false);
      }
    };
    poll();
    const timer = setInterval(poll, 4000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [bridgeLink]);

  useInput(
    (input, key) => {
      if (key.escape || input === 'q' || (key.ctrl && input === 'b')) {
        onClose();
        return;
      }
      if (input === 'r' && bridgeLink?.sampleTelemetry) {
        setSampling(true);
        Promise.resolve(bridgeLink.sampleTelemetry())
          .then((hw) => {
            if (hw && push) {
              push({
                type: 'notice',
                message: `bridge telemetry refreshed — SM ${hw.smUtilPct ?? 0}% · KV ${hw.kvUsagePct ?? 0}% · VRAM ${hw.vramUsedGiB ?? '?'}/${hw.vramTotalGiB ?? '?'} GiB`,
              });
            }
          })
          .catch(() => {})
          .finally(() => setSampling(false));
      }
    },
    { isActive: true },
  );

  const paneWidth = Math.max(40, (width || 80) - 2);
  const innerCols = Math.max(24, paneWidth - 6);

  if (!bridgeLink) {
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={colors.dim}
        paddingX={1}
        marginLeft={1}
        width={paneWidth}
      >
        <Text bold color={colors.accent}>
          Baffle E2EE Bridge
        </Text>
        <Text color={colors.dim}>
          No embedded Baffle Modal worker is attached to this terminal.
        </Text>
        <Text color={colors.dim}>
          Launch both in one Ink terminal from `baffle`: `node .\bin\baffle.js serve --modal 1xb300 -m ripple-65b-preview`
        </Text>
        <Text color={colors.dim}>esc / q to close</Text>
      </Box>
    );
  }

  const st = bridgeLink.status ? bridgeLink.status() : {};
  const hw = bridgeLink.lastHw || null;
  const logs = bridgeLink.logs || [];
  const maxLogs = Math.min(10, Math.max(3, (rows || 30) - 18));
  const tailLogs = logs.slice(-maxLogs);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={colors.accent}
      paddingX={1}
      marginLeft={1}
      width={paneWidth}
    >
      <Box justifyContent="space-between">
        <Text wrap="truncate-end">
          <Text bold color={colors.accent}>
            Baffle E2EE Modal Bridge
          </Text>
          <Text color={st.state === 'ready' ? colors.ok : colors.warn}>
            {'  '}
            {glyphs.bullet} {st.state || 'ready'}
          </Text>
          <Text color={colors.dim}>
            {'  '}
            {st.gpuLabel || st.gpu || 'modal'} (TP={st.tensorParallel || 1})
          </Text>
        </Text>
        <Text color={colors.dim}>{sampling ? 'polling…' : 'live e2ee'}</Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text wrap="truncate-end">
          <Text color={colors.dim}>model      </Text>
          <Text color={colors.text}>{st.model || bridgeLink.modelAlias}</Text>
          {st.lora ? (
            <Text color={colors.op}>
              {' '}
              ({st.servingMerged ? 'merged' : 'lora'}: {st.lora})
            </Text>
          ) : null}
        </Text>
        <Text wrap="truncate-end">
          <Text color={colors.dim}>endpoint   </Text>
          <Text color={colors.text}>{bridgeLink.baseURL}</Text>
          <Text color={colors.dim}>
            {'  '}ctx {formatTokens(st.maxModelLen || 0)} {glyphs.bullet} X25519 fp=
            {st.workerPubKeyFp || 'ram-ephemeral'}
          </Text>
        </Text>
        {hw ? (
          <Text wrap="truncate-end">
            <Text color={colors.dim}>hardware   </Text>
            <Text color={colors.accent}>SM {hw.smUtilPct ?? 0}%</Text>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={colors.text}>HBM {hw.hbmBwUtilPct ?? 0}%</Text>
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={colors.text}>
              VRAM {hw.vramUsedGiB ?? '?'}/{hw.vramTotalGiB ?? '?'} GiB
            </Text>
            {hw.powerW != null ? (
              <Text color={colors.dim}>
                {' '}
                {glyphs.bullet} {hw.powerW}W
              </Text>
            ) : null}
            <Text color={colors.dim}> {glyphs.bullet} </Text>
            <Text color={colors.ok}>KV {hw.kvUsagePct ?? 0}%</Text>
            <Text color={colors.dim}>
              {' '}
              {glyphs.bullet} prefix {hw.prefixHitPct ?? 0}% {glyphs.bullet} reqs {hw.runningReqs ?? 0}
            </Text>
          </Text>
        ) : (
          <Text color={colors.dim}>hardware   sampling `/e2ee/telemetry`…</Text>
        )}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        <Text color={colors.dim} bold>
          Worker Log Tail ({logs.length} lines):
        </Text>
        {tailLogs.length ? (
          tailLogs.map((ln, idx) => (
            <Text key={idx} color={colors.dim} wrap="truncate-end">
              {'  '}
              {truncateInline(ln, innerCols)}
            </Text>
          ))
        ) : (
          <Text color={colors.dim}>  (quiet — E2EE tunnel healthy)</Text>
        )}
      </Box>

      <Box marginTop={1}>
        <Text color={colors.dim}>
          r refresh telemetry {glyphs.bullet} ctrl+b / esc / q close {glyphs.bullet} exiting davai tears down Modal GPU automatically
        </Text>
      </Box>
    </Box>
  );
}