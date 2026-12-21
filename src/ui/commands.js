/**
 * REPL-level commands. These run locally and never reach the model, except that
 * several of them deliberately add their output to context.
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { CODE_MODE_PROTOCOL, DEFAULT_PROMPTS, PROMPT_SPECS, promptDirs } from '../agent/prompt.js';
import { setSessionCodeMode } from '../session/promptedit.js';
import { checkForks, stampFork, snapshot, hashText } from '../agent/promptfork.js';
import { runShell } from '../agent/ops/shell.js';
import { gateShell } from '../agent/ops/executor.js';
import { loadImage, clipboardImage } from '../context/images.js';
import { loadVideo, youtubeRef, isYouTubeUrl } from '../context/video.js';
import { listSessions } from '../session/log.js';
import { readStream } from '../session/stream.js';
import { runCompact } from '../context/manage.js';
import { formatTokens, glyphs } from './theme.js';

const HELP = `Commands
  sh <cmd>            run a shell command; output is added to context (also $ <cmd>; sudo asks)
  tx <code>           run JS in the CoW tx REPL (queues for next turn boundary if busy)
  /tx [on|off|code]   toggle LLM Code Mode, open the tx REPL pane, or run/inspect tx
  /name [title|clear] name session & terminal/browser tab as davai-<title>
  /web [sub]          web UI sidecar: status | start [port] | stop | copy | open | rotate
  /think [off|2k|auto|show|hide]  set thinking budget or toggle display (alt+-/= or alt+↑↓)
  /budget [thk] [out] set thinking & max output budgets live (alt+,/. adjusts out)
  /act [steer note]   stop thinking & act immediately (also ctrl+o / alt+a)
  /nudge [note]       nudge the model to act or continue (works mid-turn or when idle)
  /model [id|query]   model and settings pane (--save to remember it for next time)
  /bridge             embedded Baffle E2EE Modal GPU telemetry & worker logs (also ctrl+b)
  /tps                token/s and time-to-first-token, per turn and per model (also ctrl+t)
  /context            context breakdown (also ctrl+g; /context drop-pastes clears pastes)
  /artifacts          artifacts from this session (also ctrl+a)
  /copy [n]           copy artifact #n (or latest) to clipboard
  /save [n] [path]    save artifact #n (or latest) to a workspace path
  /image [path]       attach an image (no path = clipboard, Windows)
  /video <path>       attach a video (Gemini only)
  /youtube <url>      attach a YouTube video; add minutes to cost it accurately
  /compact            compact the context now
  /status             live session, model, context, web UI & bridge summary
  /sessions           recent sessions
  /stream [n]         streamed reasoning + text for a turn, read back from disk
  /breadcrumbs [n]    flight-recorder phase & hang/lag breadcrumbs for this session
  /keys [provider]    enable a provider: see, paste or save API keys
  /env [name]         provider blocks in your .env; /env <name> switches to one
  /config             resolved configuration
  /prompts [sub]      prompt layers and fork drift: export/diff/accept/reset
  /clear              drop conversation context, keep grounding
  /yolo [on|off]      auto-approve shell commands for this session
  /events             harness events emitted vs retired this session
  /history [n]        recent prompts, across sessions (default 15)
  /replay <n>         run a prompt from /history again
  /help               this text
  /exit               quit

Keys
  esc                 cancel the running turn, or close a pane
  ←/→, ctrl+←/→       move by character or shell word (also alt+b / alt+f)
  home/end, ctrl+a/e  jump to start / end of line (ctrl+a on empty opens artifacts)
  ctrl+w, alt+d       kill word backward / forward (ctrl+k / ctrl+u kill line, ctrl+y yank)
  ctrl+r              reverse incremental history search
  tab / shift+tab     complete & cycle commands, subcommands, scripts, and paths
  ctrl+o, alt+a       act now (cut <think>, works in VS Code)
  alt+-/=, alt+↑/↓    step thinking budget (alt+,/. or alt+shift+↑/↓ steps output budget)
  ctrl+s / ctrl+x     toggle shell mode / Code Mode tx REPL
  ctrl+t / ctrl+g     throughput pane / context pane
  shift+enter         newline instead of submit
  ctrl+c              clear input line (twice on empty quits)

Input
  @path/to/file       tab-completes against the working directory
  multi-line paste    stored as [[paste#N]], expanded on submit`;

/**
 * The command table as data, for a view that offers completion.
 *
 * Parsed from HELP rather than maintained beside it: the web client and the REPL must
 * not drift, and the surest way to guarantee that is to have one list. Only the
 * Commands section is read — the Keys and Input sections below it describe bindings,
 * not commands, and `shift+enter` is not something you can type at a prompt.
 */
export function commandList() {
  const out = [];
  for (const line of HELP.split('\n')) {
    if (/^\S/.test(line) && out.length) break; // next section heading ends the table
    const m = /^ {2}(\S.*?)\s{2,}(\S.*)$/.exec(line);
    if (!m) continue;
    const usage = m[1].trim();
    const name = usage.split(/\s/)[0];
    if (!name.startsWith('/') && name !== 'sh' && name !== 'tx') continue;
    out.push({ name, usage, desc: m[2].trim() });
  }
  return out;
}

/**
 * " (from <source>)" for a variable, or '' when nothing set it. Reads cfg.varOrigins,
 * which holds sources only and never values.
 */
function origin(cfg, name) {
  const from = cfg.varOrigins?.[name];
  if (!from) return '';
  const home = `${cfg.home}/.env`;
  const label = from === home ? '~/.davai/.env' : from;
  return `  (from ${label})`;
}

/** Which providers are usable, for /config. Never a key, only whether there is one. */
function describeKeys(cfg) {
  const have = Object.keys(cfg.keys || {}).filter((p) => cfg.keys[p]);
  const missing = Object.keys(cfg.keys || {}).filter((p) => !cfg.keys[p]);
  return (
    (have.length ? have.join(', ') : 'none') +
    (missing.length ? `  (no key: ${missing.join(', ')} — /keys to add one)` : '')
  );
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}${glyphs.ellipsis}` : text;
}

/** Only the overridden prompts are worth naming; the defaults are the norm. */
function describePrompts(cfg) {
  const overridden = Object.entries(cfg.promptSources || {}).filter(
    ([, source]) => source !== 'default',
  );
  if (!overridden.length) return 'all default';
  return overridden.map(([key, source]) => `${key} ${glyphs.arrow} ${source}`).join(', ');
}

/**
 * @returns {Promise<{handled: boolean, input?: string}>}
 */
export async function handleCommand(text, deps) {
  const { session, push, setPane, exit, refresh } = deps;
  const { cfg, ledger, sandbox, log, agent, history } = session;

  // --- sh <cmd> / $ <cmd> (req 13) ---
  if (text === 'sh' || text.startsWith('sh ') || text.startsWith('$ ')) {
    const cmd = (text.startsWith('$ ') ? text.slice(1) : text.slice(2)).trim();
    if (!cmd) {
      push({ type: 'info', text: 'usage: sh <command>' });
      return { handled: true };
    }
    push({ type: 'user', text });

    // Operator-initiated, so there is no approval question. sudo may still need a
    // password: gateShell asks for it through the approval pane (requestSecret) and
    // checks it before anything runs, sharing the agent's in-memory cache.
    const gate = await gateShell({ op: 'shell', cmd }, 0, {
      sudo: agent?.sudo,
      approve: (op, index, extra) =>
        extra?.sudo && deps.requestSecret
          ? deps.requestSecret(op, extra)
          : Promise.resolve({ allow: true }),
    });

    if (!gate.allow) {
      const why = gate.message || gate.reason || 'not run';
      push({ type: 'warning', message: `not run: ${why}` });
      // In context too, so the model never assumes the command ran if asked about it.
      ledger.add({
        type: 'shell',
        label: `sh ${cmd} (not run)`,
        role: 'user',
        text: `The operator tried to run a shell command, but it was not run:\n$ ${cmd}\n${why}`,
      });
      log.event('operator-shell', { cmd, notRun: why });
      refresh();
      return { handled: true };
    }

    const ctl = new AbortController();
    session.shellController = ctl;
    let out;
    try {
      out = await runShell(
        gate.op,
        { sandbox, shellTimeout: cfg.shellTimeout, signal: ctl.signal },
        { secret: gate.secret },
      );
    } finally {
      if (session.shellController === ctl) session.shellController = null;
    }
    // sudo asked twice in one process: the cached password is stale.
    if (out.sudo?.refused) agent?.sudo?.forget();

    const body = [out.stdout, out.stderr && `stderr:\n${out.stderr}`].filter(Boolean).join('\n');
    const notes = [gate.auth, out.note].filter(Boolean);
    push({
      type: 'info',
      text: body || '(no output)',
      color: out.exitCode === 0 ? undefined : 'red',
    });
    for (const n of notes) push({ type: out.exitCode === 0 ? 'notice' : 'warning', message: n });
    push({
      type: 'notice',
      message: `exit ${out.exitCode} · ${out.durationMs}ms · added to context`,
    });

    ledger.add({
      type: 'shell',
      label: `sh ${cmd}`,
      role: 'user',
      text:
        `The operator ran a shell command:\n$ ${cmd}\nexit ${out.exitCode}\n` +
        notes.map((n) => `[${n}]\n`).join('') +
        (body || '(no output)'),
    });
    log.event('operator-shell', {
      cmd,
      exitCode: out.exitCode,
      ...(gate.auth ? { auth: gate.auth } : {}),
    });
    refresh();
    return { handled: true };
  }

  // --- tx <code>: operator Code Mode REPL (runs now if idle, queues for step boundary if busy) ---
  if (text === 'tx' || /^tx[\s\n]/.test(text)) {
    const rawCode = text.slice(2).trim();
    if (!rawCode) {
      setPane('tx');
      return { handled: true };
    }
    const expandedCode = session.pastes ? session.pastes.expand(rawCode).text : rawCode;
    push({ type: 'user', text: `tx ${expandedCode}` });
    try {
      agent.runOperatorTx(expandedCode);
      refresh();
    } catch (err) {
      push({ type: 'error', message: err.message });
    }
    return { handled: true };
  }

  const normalizedText = /^\.(?:yolo|help|exit|quit|clear|name|rename|title|status|web|copy|save|act|nudge|compact|tps|sessions)(?:\s|$)/i.test(
    text,
  )
    ? `/${text.slice(1)}`
    : text;

  if (!normalizedText.startsWith('/')) return { handled: false };

  const [rawCmd, ...rest] = normalizedText.slice(1).split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const arg = rest.join(' ');

  switch (cmd) {
    case 'help':
    case '?':
      push({ type: 'info', text: HELP });
      return { handled: true };

    case 'exit':
    case 'quit':
    case 'q':
      exit();
      return { handled: true };

    case 'name':
    case 'rename':
    case 'title': {
      const raw = arg.trim();
      if (!raw) {
        const curName = session.name || log?.name || '';
        const curTab = session.tabTitle || log?.tabTitle || (curName ? `davai-${curName}` : 'davai');
        push({
          type: 'info',
          text: curName
            ? `Session name: ${curName} (tab title: ${curTab})\nUsage: /name <session-name> · /name clear`
            : `Session is unnamed (tab title: ${curTab})\nUsage: /name <session-name>`,
        });
        return { handled: true };
      }
      const shouldClear = /^(?:clear|--clear|none|off|reset)$/i.test(raw);
      const target = shouldClear ? '' : raw;
      const updated =
        typeof session.setName === 'function'
          ? session.setName(target, { source: 'operator' })
          : typeof log?.setName === 'function'
            ? log.setName(target, { source: 'operator' })
            : {
                name: target.replace(/^(?:davai|baffle)-/i, '').trim(),
                tabTitle: target
                  ? `davai-${target.replace(/^(?:davai|baffle)-/i, '').trim()}`
                  : 'davai',
              };
      refresh();
      push({
        type: 'notice',
        message: updated.name
          ? `session named "${updated.name}" ${glyphs.arrow} tab title "${updated.tabTitle}"`
          : 'cleared session name (tab title "davai")',
      });
      return { handled: true };
    }

    case 'status': {
      const { formatThinkBudget } = await import('./budgets.js');
      const curName = session.name || log?.name || '';
      const curTab = session.tabTitle || log?.tabTitle || (curName ? `davai-${curName}` : 'davai');
      const pct = ledger?.limit ? Math.round((ledger.tokens / ledger.limit) * 100) : 0;
      const s = agent?.stats || {};
      const lines = [
        `Session ${log?.id || 'live'}${curName ? ` [${curTab}]` : ''} (${process.platform}/${process.arch})`,
        `  model        ${cfg.provider}/${cfg.model.id}${cfg.model.effort ? ` (effort ${cfg.effort})` : ''}`,
        `  budgets      think:${formatThinkBudget(cfg.thinkBudget)} · out:${formatTokens(cfg.maxTokens)}`,
        `  context      ${formatTokens(ledger?.tokens || 0)} / ${formatTokens(ledger?.limit || cfg.contextLimit)} (${pct}%)`,
        `  code mode    ${cfg.codeMode ? 'on' : 'off'} (${Object.keys(agent?.txState || {}).length} state key(s), ${agent?.txHistory?.length || 0} tx run(s))`,
        `  yolo         ${cfg.yolo ? 'on' : 'off'}`,
        `  turns / ops  ${s.turns || 0} turn(s) · ${s.ops || 0} op(s)`,
        `  web ui       ${session.sidecar ? `${session.sidecar.baseUrl} (token active · /web copy | /web open | /web rotate)` : 'off (run /web start or launch with --web)'}`,
        ...(session.bridgeLink
          ? [`  e2ee bridge  ${session.bridgeLink.status?.()?.gpu || 'modal'} (${session.bridgeLink.baseURL || 'active'})`]
          : []),
        `  workspace    ${sandbox?.writeRoot || cfg.cwd}`,
      ];
      push({ type: 'info', text: lines.join('\n') });
      return { handled: true };
    }

    case 'web': {
      const sub = (rest[0] || 'status').toLowerCase();
      if (sub === 'start' || (!session.sidecar && /^\d+$/.test(sub))) {
        if (session.sidecar) {
          push({ type: 'notice', message: `web UI already running ${glyphs.arrow} ${session.sidecar.url}` });
          return { handled: true };
        }
        const reqPort = /^\d+$/.test(sub)
          ? Number(sub)
          : /^\d+$/.test(rest[1] || '')
            ? Number(rest[1])
            : cfg.web?.port ?? 7878;
        const starter =
          session.startSidecar ||
          (await import('./start.js')).startSidecar.bind(null, session);
        try {
          const sidecar = await starter({ port: reqPort, host: cfg.web?.host || '127.0.0.1' });
          push({
            type: 'info',
            text: [
              `Web UI started on ${sidecar.baseUrl}`,
              `  URL    ${sidecar.url}`,
              `  Token  ${sidecar.token}`,
              `  Commands: /web copy · /web open · /web rotate · /web stop`,
            ].join('\n'),
          });
        } catch (err) {
          push({ type: 'error', message: `could not start web UI: ${err.message}` });
        }
        return { handled: true };
      }
      if (!session.sidecar) {
        push({
          type: 'info',
          text: 'web UI is not active — run `/web start [port]` here or launch with `davai --web`',
        });
        return { handled: true };
      }
      if (sub === 'stop') {
        await session.sidecar.stop();
        push({ type: 'notice', message: 'stopped web UI server and invalidated session token' });
        return { handled: true };
      }
      if (sub === 'rotate') {
        const nextToken = session.sidecar.rotateToken(rest[1]);
        push({
          type: 'info',
          text: [
            'Rotated web UI token and closed prior SSE streams:',
            `  New URL    ${session.sidecar.url}`,
            `  New Token  ${nextToken}`,
          ].join('\n'),
        });
        return { handled: true };
      }
      if (sub === 'copy') {
        try {
          const { writeClipboard } = await import('../context/artifacts.js');
          await writeClipboard(session.sidecar.url);
          push({ type: 'notice', message: 'copied authenticated web UI URL to clipboard' });
        } catch (err) {
          push({ type: 'warning', message: err.message });
        }
        return { handled: true };
      }
      if (sub === 'open') {
        const opener = session.openBrowserUrl || (await import('./start.js')).openBrowserUrl;
        opener(session.sidecar.url);
        push({ type: 'notice', message: `opened ${session.sidecar.baseUrl} in default browser` });
        return { handled: true };
      }
      push({
        type: 'info',
        text: [
          `Web UI Server (${session.sidecar.baseUrl})`,
          `  Token     ${session.sidecar.token}`,
          `  Auth URL  ${session.sidecar.url}`,
          `  Commands  /web copy · /web open · /web rotate · /web stop`,
        ].join('\n'),
      });
      return { handled: true };
    }

    case 'model': {
      // --save additionally remembers the choice in settings.json. Without it a switch
      // is for this session only, which is the common case and the safe default: a
      // model tried once should not become the default for every project.
      const save = /(^|\s)--save(\s|$)/.test(arg);
      const argText = arg.replace(/(^|\s)--save(\s|$)/, ' ').trim();
      if (!argText) {
        session.modelPersist = save;
        setPane('model');
        return { handled: true };
      }
      // `/model openrouter` switches provider and opens the pane; `/model provider/slug`
      // or `/model <known-id>` switches directly; otherwise treat `arg` as a filter query.
      // The switch itself is session/models.js, shared with the pane and the browser.
      const { PROVIDERS, findModel } = await import('../config/models.js');
      const { applyModelChange } = await import('../session/models.js');
      const trimmed = argText;
      if (PROVIDERS.includes(trimmed.toLowerCase())) {
        const nextProv = trimmed.toLowerCase();
        if (!cfg.keys?.[nextProv]) {
          // Naming a provider with no key is the single most common way an operator
          // asks to enable one. Send them where that happens instead of refusing.
          push({
            type: 'warning',
            message: `no API key for ${nextProv} — /keys ${nextProv} to add one`,
          });
          session.keysProvider = nextProv;
          setPane('keys');
          return { handled: true };
        }
        // Browsed, not switched: naming a provider alone says nothing about which of its
        // models to run, and the pane's enter is what commits.
        session.modelBrowse = nextProv;
        session.modelPersist = save;
        setPane('model');
        return { handled: true };
      }
      const isSlug = trimmed.includes('/');
      const known = findModel(trimmed);
      if (isSlug || known) {
        const targetProvider = known
          ? known.provider
          : isSlug && cfg.keys?.openrouter
            ? 'openrouter'
            : cfg.provider;
        try {
          const r = await applyModelChange(
            session,
            { provider: targetProvider, model: trimmed },
            { persist: save },
          );
          for (const message of r.notices) push({ type: 'warning', message });
          push({
            type: 'notice',
            message:
              `model ${glyphs.arrow} ${trimmed} (${r.provider}, ${formatTokens(r.contextLimit)} context)` +
              (r.persisted ? ' · saved as the default' : ' · this session only'),
          });
          refresh();
        } catch (err) {
          push({ type: 'error', message: `could not switch model: ${err.message}` });
        }
        return { handled: true };
      }
      session.modelSearch = trimmed;
      session.modelPersist = save;
      setPane('model');
      return { handled: true };
    }

    case 'bridge':
    case 'baffle':
    case 'gpu':
      setPane('bridge');
      return { handled: true };

    case 'tps':
    case 'throughput':
    case 'speed':
    case 'perf':
      setPane('tps');
      return { handled: true };

    case 'context': {
      const sub = (rest[0] || '').toLowerCase();
      if (sub === 'drop-pastes' || sub === 'clear-pastes') {
        session.pastes?.items?.clear?.();
        push({ type: 'notice', message: 'cleared stored multi-line paste buffer' });
        return { handled: true };
      }
      setPane('context');
      return { handled: true };
    }

    case 'artifacts':
      setPane('artifacts');
      return { handled: true };

    case 'copy': {
      const items = session.artifacts?.items || [];
      if (!items.length) {
        push({ type: 'info', text: 'no artifacts captured in this session yet' });
        return { handled: true };
      }
      const targetN = rest[0] ? Number.parseInt(rest[0], 10) : items[items.length - 1].n;
      try {
        const item = await session.artifacts.copy(targetN);
        push({
          type: 'notice',
          message: `copied artifact #${item.n} (${item.lang}, ${item.lines} lines) to clipboard`,
        });
      } catch (err) {
        push({ type: 'error', message: err.message });
      }
      return { handled: true };
    }

    case 'save': {
      const items = session.artifacts?.items || [];
      if (!items.length) {
        push({ type: 'info', text: 'no artifacts captured in this session yet' });
        return { handled: true };
      }
      let targetN = items[items.length - 1].n;
      let destPath = arg.trim();
      if (rest.length >= 2 && /^\d+$/.test(rest[0])) {
        targetN = Number.parseInt(rest[0], 10);
        destPath = arg.replace(/^\d+\s+/, '').trim();
      } else if (rest.length === 1 && /^\d+$/.test(rest[0])) {
        targetN = Number.parseInt(rest[0], 10);
        destPath = '';
      }
      try {
        if (!destPath) {
          const { suggestName } = await import('../context/artifacts.js');
          const found = session.artifacts.get(targetN);
          if (!found) throw new Error(`no artifact #${targetN}`);
          destPath = suggestName(found);
        }
        const saved = session.artifacts.save(targetN, destPath, {
          sandbox: session.sandbox,
          journal: session.journal,
        });
        push({
          type: 'notice',
          message: `saved artifact #${targetN} ${glyphs.arrow} ${saved.path} (${saved.bytes} bytes${saved.overwrote ? ', overwritten' : ''})`,
        });
      } catch (err) {
        push({ type: 'error', message: err.message });
      }
      return { handled: true };
    }

    case 'tx':
    case 'repl':
    case 'codemode': {
      const trimmedArg = arg.trim();
      if (!trimmedArg) {
        setPane('tx');
        return { handled: true };
      }
      if (/^(--on|on|--enable|enable|--off|off|--disable|disable)$/i.test(trimmedArg)) {
        const want = /^(--on|on|--enable|enable)$/i.test(trimmedArg);
        try {
          const r = setSessionCodeMode(session, want);
          log?.event?.('code-mode', { enabled: want, staged: r.staged });
          push({
            type: 'notice',
            message: want
              ? r.staged
                ? 'Code Mode enabled — LLM tx protocol queued for next turn boundary (rebuilds prompt cache)'
                : `Code Mode enabled — LLM tx protocol injected into system prompt (~${formatTokens(r.after || ledger.systemTokens)} tokens)`
              : r.staged
                ? 'Code Mode disabled — system prompt rebuild queued for next turn boundary'
                : 'Code Mode disabled — LLM tx protocol removed from system prompt',
          });
          refresh();
        } catch (err) {
          push({ type: 'error', message: err.message });
        }
        return { handled: true };
      }
      if (trimmedArg === '--prompt' || trimmedArg === 'prompt') {
        push({
          type: 'info',
          text: [
            `Code Mode LLM Addendum — ${cfg.codeMode ? 'ACTIVE in system prompt' : 'INACTIVE (enable with /tx on or --code-mode)'}`,
            '',
            CODE_MODE_PROTOCOL,
          ].join('\n'),
        });
        return { handled: true };
      }
      if (trimmedArg === '--state' || trimmedArg === 'state') {
        const snap = agent?.txSnapshot?.() || { stateKeys: [], statePreview: {}, queued: [] };
        const keys = snap.stateKeys || [];
        const lines = [
          `Code Mode REPL state (${keys.length} key${keys.length === 1 ? '' : 's'}${snap.queued?.length ? `, ${snap.queued.length} queued` : ''})`,
          ...(keys.length
            ? keys.map((k) => `  ${k} = ${snap.statePreview[k]}`)
            : ['  (empty)']),
        ];
        push({ type: 'info', text: lines.join('\n') });
        return { handled: true };
      }
      if (trimmedArg === '--clear-state') {
        if (agent?.txState) {
          for (const k of Object.keys(agent.txState)) delete agent.txState[k];
        }
        log?.saveTxState?.(agent?.txState);
        log?.event?.('tx-state-clear', {});
        push({ type: 'notice', message: 'tx state cleared' });
        refresh();
        return { handled: true };
      }
      const rawTail = text.replace(/^\/\S+\s+/, '');
      const expandedCode = session.pastes ? session.pastes.expand(rawTail).text : rawTail;
      push({ type: 'user', text: `tx ${expandedCode}` });
      try {
        agent.runOperatorTx(expandedCode);
        refresh();
      } catch (err) {
        push({ type: 'error', message: err.message });
      }
      return { handled: true };
    }

    case 'compact': {
      // Through manage.js rather than compact.js directly, so this takes the same lock
      // the agent's auto-compact and the web route do. Typing /compact mid-run used to
      // reshape the segment array underneath a compaction already in flight.
      push({ type: 'notice', message: 'compacting…' });
      try {
        const result = await runCompact(ledger, {
          cfg,
          makeProvider: agent.makeProvider,
          onEvent: (e) => push({ type: 'warning', message: e.message }),
        });
        if (result.actions.length) log?.event?.('compact', result);
        push({ type: 'compact', ...result });
        refresh();
      } catch (err) {
        push({
          type: 'warning',
          message:
            err?.code === 'LEDGER_BUSY'
              ? 'a compaction is already running — wait for it to finish'
              : `compaction failed: ${err.message}`,
        });
      }
      return { handled: true };
    }

    case 'events': {
      const rows = agent.eventSummary();
      const total = rows.reduce((n, r) => n + r.emitted, 0);
      const unretired = rows.filter((r) => r.unretired > 0);
      const undeclared = rows.filter((r) => !r.declared);
      const silent = rows.filter((r) => r.declared && r.emitted === 0);

      const lines = rows
        .filter((r) => r.emitted > 0)
        .map((r) => {
          const flag = r.unretired
            ? `  ${glyphs.warn} ${r.unretired} unretired`
            : !r.declared
              ? `  ${glyphs.warn} not in EVENTS`
              : '';
          return `  ${r.name.padEnd(18)}${String(r.emitted).padStart(6)}${flag}`;
        });

      if (silent.length) {
        lines.push('', `  never fired: ${silent.map((r) => r.name).join(', ')}`);
      }
      if (unretired.length || undeclared.length) {
        lines.push(
          '',
          `  ${glyphs.warn} ${unretired.length + undeclared.length} event type(s) went nowhere — ` +
            `emitted with no listener, which fails silently`,
        );
      } else if (total) {
        lines.push('', `  every one of ${total} events had a listener`);
      }

      push({ type: 'info', text: [`Events (emitted ${glyphs.arrow} retired)`, ...lines].join('\n') });
      return { handled: true };
    }

    case 'history': {
      if (!history?.length) {
        push({ type: 'info', text: 'no prompt history yet' });
        return { handled: true };
      }
      const n = Number.parseInt(arg, 10);
      const rows = history.recent(Number.isFinite(n) && n > 0 ? n : 15);
      const lines = rows.map((row) => {
        const first = row.text.split('\n')[0];
        const extra = row.text.includes('\n') ? ` ${glyphs.ellipsis}` : '';
        // Only worth naming the directory when it is not this one.
        const where = row.cwd && row.cwd !== cfg.cwd ? `  (${row.cwd})` : '';
        return `  ${String(row.n).padStart(3)}  ${truncate(first, 88)}${extra}${where}`;
      });
      push({
        type: 'info',
        text: [`Prompt history (${history.length} total) — /replay <n>`, ...lines].join('\n'),
      });
      return { handled: true };
    }

    case 'replay': {
      const n = Number.parseInt(arg, 10);
      if (!Number.isFinite(n) || n === 0) {
        push({ type: 'warning', message: '/replay takes a number from /history (or -1 for the last)' });
        return { handled: true };
      }
      const prompt = history?.at(n);
      if (prompt == null) {
        push({ type: 'warning', message: `no prompt ${n} in history (${history?.length || 0} recorded)` });
        return { handled: true };
      }
      push({ type: 'notice', message: `replaying ${n}: ${truncate(prompt.split('\n')[0], 72)}` });
      // Not handled: the caller submits this as though it had just been typed.
      return { handled: false, input: prompt };
    }

    case 'yolo': {
      const want = arg ? /^(on|1|true|yes)$/i.test(arg) : !cfg.yolo;
      if (arg && !/^(on|off|1|0|true|false|yes|no)$/i.test(arg)) {
        push({ type: 'warning', message: `/yolo takes on or off (got "${arg}")` });
        return { handled: true };
      }
      cfg.yolo = want;
      log.event('yolo', { enabled: want });
      push(
        want
          ? {
              type: 'warning',
              message:
                'yolo on — shell commands run without asking. The write jail and ' +
                'read allowlist still apply; only the prompt is gone.',
            }
          : { type: 'notice', message: 'yolo off — shell commands need approval again' },
      );
      refresh();
      return { handled: true };
    }

    case 'clear': {
      const before = ledger.tokens;
      ledger.segments = ledger.segments.filter((s) => s.type === 'grounding');
      if (session.pendingAttachments) session.pendingAttachments.length = 0;
      log?.event?.('context-clear', {});
      push({
        type: 'notice',
        message: `context cleared (${formatTokens(before - ledger.tokens)} tokens freed); grounding kept`,
      });
      refresh();
      return { handled: true };
    }

    case 'image': {
      if (!cfg.model.vision) {
        push({ type: 'warning', message: `${cfg.model.id} has no vision support` });
        return { handled: true };
      }
      try {
        const fromClipboard = !arg || arg === 'clipboard';
        const img = fromClipboard ? clipboardImage(os.tmpdir()) : loadImage(arg, sandbox);
        if (!img) {
          push({
            type: 'warning',
            message:
              process.platform === 'win32'
                ? 'no image on the clipboard'
                : 'clipboard images are only wired up on Windows — pass a path instead',
          });
          return { handled: true };
        }
        const spec = {
          type: 'paste',
          label: `image ${img.name} (${Math.round(img.bytes / 1024)}kB)`,
          role: 'user',
          image: img,
          ...(!fromClipboard ? { _sourcePath: img.name } : {}),
        };
        if (agent?.busy) {
          (session.pendingAttachments ||= []).push(spec);
          push({
            type: 'notice',
            message: `queued ${img.name} (~${img.tokens} tokens) — attaches with your next steer or prompt`,
          });
        } else {
          const { _sourcePath, ...clean } = spec;
          ledger.add(clean);
          log?.event?.('attachment', {
            kind: 'image',
            label: clean.label,
            name: img.name,
            ...(_sourcePath ? { path: _sourcePath } : {}),
            mediaType: img.mediaType,
            bytes: img.bytes,
            tokens: img.tokens,
          });
          push({ type: 'notice', message: `attached ${img.name} (~${img.tokens} tokens)` });
        }
        refresh();
      } catch (err) {
        push({ type: 'error', message: err.message });
      }
      return { handled: true };
    }

    case 'video': {
      if (!cfg.model.video) {
        push({
          type: 'warning',
          message:
            `${cfg.model.id} does not accept video — only Gemini models take it natively. ` +
            'Switch model with /model, or extract frames and use /image.',
        });
        return { handled: true };
      }
      if (!arg) {
        // No clipboard branch: there is no "copy a video" the way there is for an image,
        // and a path is the only sensible source.
        push({ type: 'warning', message: 'usage: /video <path>' });
        return { handled: true };
      }
      try {
        const vid = loadVideo(arg, sandbox);
        const spec = {
          type: 'paste',
          label: `video ${vid.name} (${(vid.bytes / 1024 / 1024).toFixed(1)}MB)`,
          role: 'user',
          video: vid,
          _sourcePath: vid.name,
        };
        if (agent?.busy) {
          (session.pendingAttachments ||= []).push(spec);
          push({
            type: 'notice',
            message: `queued ${vid.name} (~${vid.tokens} tokens) — attaches with your next steer or prompt`,
          });
        } else {
          const { _sourcePath, ...clean } = spec;
          ledger.add(clean);
          log?.event?.('attachment', {
            kind: 'video',
            label: clean.label,
            name: vid.name,
            path: _sourcePath,
            mediaType: vid.mediaType,
            bytes: vid.bytes,
            tokens: vid.tokens,
          });
          push({
            type: 'notice',
            message: `attached ${vid.name} (~${vid.tokens} tokens, estimated from file size)`,
          });
        }
        refresh();
      } catch (err) {
        push({ type: 'error', message: err.message });
      }
      return { handled: true };
    }

    case 'youtube': {
      if (!cfg.model.video) {
        push({
          type: 'warning',
          message:
            `${cfg.model.id} does not accept video — only Gemini models take it natively. ` +
            'Switch model with /model.',
        });
        return { handled: true };
      }
      // "<url> [minutes]" — the duration is optional and only affects the context
      // estimate, never what is sent.
      const [url, mins] = (arg || '').split(/\s+/);
      if (!url) {
        push({ type: 'warning', message: 'usage: /youtube <url> [minutes]' });
        return { handled: true };
      }
      if (!isYouTubeUrl(url)) {
        push({
          type: 'warning',
          message: `${url} is not a YouTube URL. Use /video <path> for a local file.`,
        });
        return { handled: true };
      }
      const yt = youtubeRef(url, { minutes: Number(mins) });
      const spec = {
        type: 'paste',
        label: `youtube ${yt.uri}`,
        role: 'user',
        video: yt,
      };
      if (agent?.busy) {
        (session.pendingAttachments ||= []).push(spec);
        push({
          type: 'notice',
          message: yt.assumed
            ? `queued ${yt.uri} (~${yt.tokens} tokens, assuming ${yt.minutes} minutes) — attaches with your next steer or prompt`
            : `queued ${yt.uri} (~${yt.tokens} tokens for ${yt.minutes} minutes) — attaches with your next steer or prompt`,
        });
      } else {
        ledger.add(spec);
        log?.event?.('attachment', {
          kind: 'youtube',
          label: spec.label,
          uri: yt.uri,
          minutes: yt.minutes,
          assumed: yt.assumed,
          tokens: yt.tokens,
        });
        push({
          type: 'notice',
          message: yt.assumed
            ? `attached ${yt.uri} (~${yt.tokens} tokens, assuming ${yt.minutes} minutes)`
            : `attached ${yt.uri} (~${yt.tokens} tokens for ${yt.minutes} minutes)`,
        });
      }
      refresh();
      return { handled: true };
    }

    case 'stream': {
      // Flush first: the tail of the turn in flight is still buffered.
      log.stream?.flush();
      const turns = readStream(log.dir);
      if (!turns.length) {
        push({ type: 'info', text: 'nothing streamed to disk yet this session' });
        return { handled: true };
      }
      const n = Number.parseInt(arg, 10);
      const picked =
        Number.isFinite(n) && n > 0 ? turns.filter((t) => t.turn === n) : turns.slice(-1);
      if (!picked.length) {
        push({
          type: 'warning',
          message: `no turn ${n} on disk (streamed: ${turns.map((t) => t.turn).join(', ')})`,
        });
        return { handled: true };
      }
      const lines = [];
      for (const t of picked) {
        const how =
          t.status === 'ok'
            ? t.stop || 'ok'
            : t.error
              ? `${t.status}: ${t.error}`
              : t.status === 'open'
                ? 'open — no end marker, the turn never finished'
                : t.status;
        lines.push(
          `turn ${t.turn}${t.attempts ? ` (${t.attempts} attempts)` : ''} ${glyphs.arrow} ${how}` +
            `  ${t.thinking.length} chars thinking, ${t.text.length} chars text`,
        );
        if (t.thinking) lines.push('', '--- thinking ---', t.thinking);
        if (t.text) lines.push('', '--- text ---', t.text);
      }
      lines.push('', `${turns.length} turn(s) in ${path.join(log.dir, 'stream.jsonl')}`);
      push({ type: 'info', text: lines.join('\n') });
      return { handled: true };
    }

    case 'breadcrumbs':
    case 'flight': {
      const { readBreadcrumbs } = await import('../session/flight.js');
      const rows = readBreadcrumbs(log.dir);
      if (!rows.length) {
        push({ type: 'info', text: 'no breadcrumbs recorded yet this session' });
        return { handled: true };
      }
      const limit = Number.parseInt(arg, 10);
      const picked = rows.slice(-(Number.isFinite(limit) && limit > 0 ? limit : 25));
      const lines = picked.map((r) => {
        const time = String(r.ts || '').slice(11, 23);
        if (r.kind === 'phase') {
          const prev = r.prev ? ` (after ${r.prev} ${r.prevMs}ms)` : '';
          const extra = Object.entries(r)
            .filter(([k]) => !['ts', 'pid', 'kind', 'phase', 'prev', 'prevMs'].includes(k))
            .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
            .join(' ');
          return `  ${time}  phase  ${r.phase}${prev}${extra ? `  ${extra}` : ''}`;
        }
        if (r.kind === 'event-loop-lag') {
          return `  ${time}  ${glyphs.warn} LAG ${r.lagMs}ms during ${r.phase} (${r.phaseElapsedMs}ms in phase, heap ${r.heapMb}MB)`;
        }
        if (r.kind === 'stall-heartbeat') {
          return `  ${time}  ${glyphs.warn} STALL ${Math.round(r.elapsedMs / 1000)}s in ${r.phase} (heap ${r.heapMb}MB)`;
        }
        if (r.kind === 'crash') {
          return `  ${time}  ${glyphs.cross} CRASH ${r.crashType} in ${r.phase}: ${r.message}`;
        }
        return `  ${time}  ${r.kind}  ${r.event || r.reason || ''} (${r.phase || r.lastPhase || ''})`;
      });
      lines.push('', `${rows.length} record(s) in ${path.join(log.dir, 'breadcrumbs.jsonl')}`);
      push({ type: 'info', text: lines.join('\n') });
      return { handled: true };
    }

    case 'sessions': {
      const limit = Math.max(1, Math.min(50, Number.parseInt(rest[0], 10) || 15));
      const rows = listSessions(cfg.home, limit);
      if (!rows.length) {
        push({ type: 'info', text: 'no sessions yet' });
        return { handled: true };
      }
      const lines = rows.map((s) => {
        const cur = s.id === log?.id ? '*' : ' ';
        const t = s.totals || {};
        const cost = t.costUnknown ? 'n/a' : `${t.costEstimated ? '~' : ''}$${(t.cost || 0).toFixed(4)}`;
        const tag = s.name ? `  [${s.tabTitle || `davai-${s.name}`}]` : '';
        return `${cur} ${s.id}  ${s.startedAt.slice(0, 19)}  ${s.model}  ${t.turns || 0}t ${t.ops || 0}ops  ${cost}${tag}`;
      });
      push({ type: 'info', text: ['Recent sessions (resume by id or name: davai --resume <id|name>)', ...lines].join('\n') });
      return { handled: true };
    }

    case 'prompts': {
      const dirs = cfg.promptDirs || promptDirs(cfg.home, cfg.cwd);
      const [sub, ...flags] = rest.filter(Boolean);

      const forks = checkForks({ sources: cfg.promptSources, layers: cfg.promptLayers });
      const driftOf = (key) => {
        if (forks.stale.some((s) => s.key === key)) return 'STALE';
        if (forks.unstamped.some((u) => u.key === key)) return 'unstamped';
        return '';
      };

      if (!sub) {
        const lines = PROMPT_SPECS.map((s) => {
          const layer = cfg.promptLayers?.[s.key] || 'default';
          const where = layer === 'default' ? 'built-in' : cfg.promptSources?.[s.key];
          return `  ${s.key.padEnd(10)} ${layer.padEnd(8)} ${driftOf(s.key).padEnd(10)} ${where}`;
        });
        lines.push(
          `  ${'codeMode'.padEnd(10)} ${(cfg.codeMode ? 'active' : 'off').padEnd(8)} ${''.padEnd(10)} ${
            cfg.codeMode
              ? 'CODE_MODE_PROTOCOL appended after protocol (/tx --prompt to view)'
              : 'inactive — enable with /tx on, --code-mode, or DAVAI_CODE_MODE=true'
          }`,
        );
        push({
          type: 'info',
          text: [
            `Prompts (highest wins: built-in ${glyphs.arrow} home ${glyphs.arrow} project)`,
            ...lines,
            '',
            `  home     ${dirs.home}`,
            `  project  ${dirs.project}`,
            '',
            '  /prompts export [--force]   write the resolved prompts to ./.prompts',
            '  /prompts diff <key>         what changed in the built-in since you forked',
            "  /prompts accept <key|all>   keep yours, re-baseline against today's built-in",
            '  /prompts reset <key>        discard yours and use the built-in',
          ].join('\n'),
        });
        return { handled: true };
      }

      // --- drift resolution ---

      if (sub === 'diff' || sub === 'accept' || sub === 'reset') {
        const key = flags[0];
        const known = PROMPT_SPECS.map((s) => s.key);

        if (sub === 'accept' && key === 'all') {
          const drifted = [...forks.stale, ...forks.unstamped];
          if (!drifted.length) {
            push({ type: 'notice', message: 'every override is already current' });
            return { handled: true };
          }
          // Overrides may sit in different directories (home and project), and each
          // directory carries its own manifest.
          const byDir = new Map();
          for (const f of drifted) byDir.set(f.dir, [...(byDir.get(f.dir) || []), f.key]);
          for (const [dir, ks] of byDir) stampFork(dir, ks);
          const keys = drifted.map((f) => f.key);
          log.event('prompts-accept', { keys });
          push({
            type: 'notice',
            message: `re-baselined ${keys.join(', ')} against the current built-ins`,
          });
          refresh();
          return { handled: true };
        }

        if (!key || !known.includes(key)) {
          push({ type: 'warning', message: `usage: /prompts ${sub} <${known.join('|')}>` });
          return { handled: true };
        }
        if ((cfg.promptLayers?.[key] || 'default') === 'default') {
          push({ type: 'notice', message: `${key} is not overridden — nothing to ${sub}` });
          return { handled: true };
        }
        const file = cfg.promptSources?.[key];
        const spec = PROMPT_SPECS.find((s) => s.key === key);

        if (sub === 'diff') {
          const entry = forks.stale.find((s) => s.key === key);
          push({
            type: 'info',
            text: [
              `${key}  ${file}`,
              entry
                ? `  forked from davai ${entry.forkedVersion} (${entry.forkedHash}); ` +
                  `built-in is now ${entry.currentVersion} (${entry.currentHash})`
                : `  no recorded drift (built-in hash ${hashText(spec.text)})`,
              '',
              '--- current built-in ---',
              spec.text,
              '',
              '--- yours ---',
              cfg.prompts?.[key] ?? '(unreadable)',
            ].join('\n'),
          });
          return { handled: true };
        }

        if (sub === 'accept') {
          stampFork(path.dirname(file), [key]);
          log.event('prompts-accept', { keys: [key] });
          push({
            type: 'notice',
            message: `${key} re-baselined against the current built-in; ${file} is unchanged`,
          });
          refresh();
          return { handled: true };
        }

        // reset: remove the override so the built-in applies again on relaunch.
        try {
          const kept = snapshot(file);
          fs.rmSync(file);
          log.event('prompts-reset', { key, file, snapshot: kept });
          push({
            type: 'notice',
            message:
              `${key} reset to the built-in — ${file} removed` +
              (kept ? ` (copy kept at ${kept})` : '') +
              '; applies on relaunch',
          });
        } catch (err) {
          push({ type: 'warning', message: `reset failed: ${err.message}` });
        }
        return { handled: true };
      }

      if (sub !== 'export' || flags.some((f) => f !== '--force')) {
        push({
          type: 'warning',
          message:
            'usage: /prompts [export [--force] | diff <key> | accept <key|all> | reset <key>]',
        });
        return { handled: true };
      }
      const force = flags.includes('--force');

      let targets;
      try {
        targets = PROMPT_SPECS.map((spec) => ({
          spec,
          abs: sandbox.resolveForWrite(path.join(dirs.project, spec.file)),
        }));
      } catch (err) {
        push({ type: 'warning', message: `not exported: ${err.message}` });
        return { handled: true };
      }

      // Check every file before writing any, so a refusal leaves nothing half-exported.
      const existing = targets.filter((t) => fs.existsSync(t.abs));
      if (existing.length && !force) {
        push({
          type: 'warning',
          message:
            `not exported: ${existing.map((t) => sandbox.rel(t.abs)).join(', ')} ` +
            `already exist${existing.length === 1 ? 's' : ''} — /prompts export --force to overwrite`,
        });
        return { handled: true };
      }

      const values = cfg.prompts || DEFAULT_PROMPTS;
      try {
        fs.mkdirSync(path.dirname(targets[0].abs), { recursive: true });
        for (const t of targets) {
          if (force) snapshot(t.abs);
          fs.writeFileSync(t.abs, values[t.spec.key]);
        }
        // Record what the built-ins looked like at the moment of the fork. Without this
        // an exported file is indistinguishable from one forked years ago, and the drift
        // check can only shrug at it.
        stampFork(
          path.dirname(targets[0].abs),
          targets.map((t) => t.spec.key),
        );
      } catch (err) {
        push({ type: 'warning', message: `export failed: ${err.message}` });
        return { handled: true };
      }
      log.event('prompts-export', { dir: dirs.project, force, files: targets.length });
      push({
        type: 'notice',
        message:
          `exported ${targets.length} prompts to ${sandbox.rel(path.dirname(targets[0].abs))}/ — ` +
          `edits apply on relaunch, and these now shadow $DAVAI_HOME/prompts for this project`,
      });
      return { handled: true };
    }

    /**
     * `/keys` — see which providers are usable; `/keys <provider> <key>` makes one so.
     *
     * A key typed at the prompt is in the scrollback and in history.jsonl, so the bare
     * form opens the pane, where the input is masked and never recorded. The inline form
     * stays because it is the only thing that works over a pipe in headless mode, and it
     * scrubs itself from history below.
     */
    case 'keys':
    case 'providers': {
      const { keyState, setProviderKey, clearProviderKey } = await import('../session/keys.js');
      const words = arg.split(/\s+/).filter(Boolean);
      const save = words.includes('--save');
      const noVerify = words.includes('--no-verify');
      const rest2 = words.filter((w) => !w.startsWith('--'));
      const [who, secret] = rest2;

      if (!who) {
        const rows = keyState(cfg).map((p) => {
          const mark = p.current ? glyphs.check : ' ';
          const status = p.hasKey ? `${p.masked}  (${p.varName} from ${p.origin})` : 'no key';
          return `  ${mark} ${p.name.padEnd(12)} ${status}`;
        });
        push({
          type: 'info',
          text: [
            'Providers',
            ...rows,
            '',
            `  /keys <provider>            open the pane and paste a key (not echoed)`,
            `  /keys <provider> <key>      set it for this session`,
            `  /keys <provider> <key> --save   also write it to ${cfg.home}/.env`,
            `  /keys <provider> --clear    forget it`,
          ].join('\n'),
        });
        return { handled: true };
      }

      if (words.includes('--clear')) {
        try {
          const r = clearProviderKey(session, { provider: who, persist: save });
          push({
            type: 'notice',
            message: `${r.provider} key cleared${r.persisted ? ` and removed from ${r.file}` : ' for this session'}`,
          });
          refresh();
        } catch (err) {
          push({ type: 'error', message: err.message });
        }
        return { handled: true };
      }

      if (!secret) {
        session.keysProvider = who.toLowerCase();
        session.keysPersist = save;
        setPane('keys');
        return { handled: true };
      }

      try {
        const r = await setProviderKey(session, {
          provider: who,
          key: secret,
          persist: save,
          verify: !noVerify,
        });
        for (const message of r.warnings) push({ type: 'warning', message });
        push({
          type: 'notice',
          message:
            `${r.provider} key set (${r.masked})` +
            (r.persisted ? ` · saved to ${r.file} as ${r.varName}` : ' · this session only'),
        });
        refresh();
      } catch (err) {
        push({ type: 'error', message: `key not set: ${err.message}` });
      }
      // Nothing to scrub from history.jsonl: dispatch records a line only after
      // handleCommand declines it, so a slash command is never written to disk. The
      // key does remain in this process's up-arrow buffer and in the scrollback,
      // which is why the bare `/keys <provider>` form exists.
      return { handled: true };
    }

    /**
     * `/env` — several endpoint-and-key sets in one .env, one live at a time.
     *
     * Switching is a comment/uncomment edit of $DAVAI_HOME/.env and nothing else: the
     * inactive blocks stay in the file as ordinary comments, so a key pasted six months
     * ago survives every switch since, and the file is still a .env that dotenv, Docker
     * and `set -a; . ./.env` read the same way davai does.
     */
    case 'env':
    case 'profile': {
      const { profileState, switchProfile, chooseProfileVar } = await import(
        '../session/profiles.js'
      );
      const words = arg.split(/\s+/).filter(Boolean);
      const off = words.includes('--off');
      // `/env openrouter DAVAI_MODEL=deepseek/deepseek-v4.1-flash` picks one of several
      // assignments of the same name inside a block: the headless form of the pane's
      // one-hot. Matched against the whole argument, so a value may contain spaces.
      const assign = /(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=(\S.*)$/.exec(arg);
      const want = words.filter((w) => !w.startsWith('--') && !w.includes('='))[0];

      // Bare `/env` opens the pane: switching is a keypress there, and the pane is the
      // only view that can show a block's settings without putting them in scrollback.
      // The printed list stays for headless, where there is no pane to open.
      if (!want && !off && setPane && !words.includes('--list')) {
        const hasBlocks = profileState(cfg).blocks.length > 0;
        if (hasBlocks) {
          setPane('env');
          return { handled: true };
        }
      }

      if (!want && !off) {
        const state = profileState(cfg);
        if (!state.blocks.length) {
          push({
            type: 'info',
            text: [
              `No provider blocks in ${state.file}.`,
              '',
              'A block is a sentinel comment and the settings under it:',
              '',
              '  #---# mistral',
              '  DAVAI_PROVIDER=openai',
              '  DAVAI_BASE_URL=https://api.mistral.ai/v1',
              '  DAVAI_OPENAI_API_KEY=sk-...',
              '  #-end-provider-#',
              '',
              'A block runs to the next sentinel, to #-end-provider-#, or to end of file.',
              'Settings above the first sentinel always apply. `##` marks a comment davai',
              'will never uncomment. /env <name> then makes one live and the rest inert.',
            ].join('\n'),
          });
          return { handled: true };
        }
        const rows = state.blocks.map((b) => {
          const mark = b.enabled ? glyphs.check : ' ';
          const what = [b.provider, b.baseURL].filter(Boolean).join(' ' + glyphs.arrow + ' ');
          const names = b.vars.map((v) => v.name).join(', ');
          return `  ${mark} ${b.name.padEnd(14)} ${what || names}`;
        });
        push({
          type: 'info',
          text: [
            `Provider blocks  (${state.file})`,
            ...rows,
            ...(state.active.length > 1
              ? [
                  '',
                  `  ${glyphs.warn || '!'} ${state.active.join(' and ')} are both live — the ` +
                    `last one in the file wins. /env <name> fixes it.`,
                ]
              : []),
            '',
            `  /env <name>     make that block live, every other block inert`,
            `  /env --off      disable them all, leaving only the settings above them`,
            `  /env <name> VAR=value   pick one of several assignments in that block`,
          ].join('\n'),
        });
        return { handled: true };
      }

      if (want && assign) {
        try {
          const r = await chooseProfileVar(session, {
            block: want,
            name: assign[1],
            value: assign[2].trim(),
          });
          for (const message of r.notices) push({ type: 'warning', message });
          push({
            type: 'notice',
            message:
              `${r.block} ${glyphs.bullet} ${r.name}=${r.value} ${glyphs.bullet} ` +
              `${r.provider} ${glyphs.arrow} ${r.model}`,
          });
          log.event('profile-select', { block: r.block, name: r.name, value: r.value });
          refresh();
        } catch (err) {
          push({ type: 'error', message: err.message });
        }
        return { handled: true };
      }

      try {
        const r = await switchProfile(session, off ? null : want);
        for (const message of r.notices) push({ type: 'warning', message });
        push({
          type: 'notice',
          message: r.block
            ? `${r.block} is live — ${r.provider} ${glyphs.arrow} ${r.model}` +
              (r.baseURL ? ` at ${r.baseURL}` : '') +
              (r.disabled.length ? ` (${r.disabled.length} setting(s) commented out)` : '')
            : `all provider blocks disabled — ${r.provider} ${glyphs.arrow} ${r.model}`,
        });
        log.event('profile-switch', { block: r.block, provider: r.provider, model: r.model });
        refresh();
      } catch (err) {
        push({ type: 'error', message: err.message });
      }
      return { handled: true };
    }

    case 'act': {
      if (!session.agent?.busy) {
        push({ type: 'warning', message: 'nothing is running right now' });
        return { handled: true };
      }
      const res = session.agent.actNow(arg);
      push({
        type: 'notice',
        message: res.ok
          ? `cutting <think> (${res.mode}) — acting immediately${arg ? `: ${arg}` : ''}`
          : 'could not trigger act-now',
      });
      return { handled: true };
    }

    case 'nudge': {
      if (session.agent?.busy) {
        const res =
          typeof session.agent.nudge === 'function'
            ? session.agent.nudge(arg)
            : { ok: session.agent.steer(arg || 'Continue and emit da_ops or conclude.'), mode: 'queued-step' };
        push({
          type: 'notice',
          message: res.ok
            ? `nudged model (${res.mode})${arg ? `: ${arg}` : ''}`
            : 'could not nudge running turn',
        });
        return { handled: true };
      }
      const prompt =
        arg.trim() ||
        'Continue from where you left off: emit the next da_ops batch to make progress, or state plainly that the work is complete.';
      return { handled: false, input: prompt };
    }

    case 'think':
    case 'budget': {
      const {
        formatThinkBudget,
        parseOutBudget,
        parseThinkBudget,
        sendBridgeControl,
      } = await import('./budgets.js');
      const parts = arg.split(/\s+/).filter(Boolean);
      if (!parts.length) {
        push({
          type: 'info',
          text: [
            `Thinking & Output Controls`,
            `  think display  ${cfg.thinkingVisible !== false ? 'visible' : 'hidden'}  (/think show | hide)`,
            `  think budget   ${formatThinkBudget(cfg.thinkBudget)}  (alt+-/=, alt+↑/↓, or DAVAI_MOUSE=1 alt/shift+wheel; /think off | 512 | 2k | 8k | auto)`,
            `  effort         ${cfg.effort}  (/model settings or --effort low|medium|high|xhigh|max)`,
            `  output budget  ${formatTokens(cfg.maxTokens)} / ${formatTokens(cfg.model?.maxOutput || 65536)}  (alt+,/. or alt+shift+↑/↓; /budget <think> <out>)`,
          ].join('\n'),
        });
        return { handled: true };
      }
      if (cmd === 'think' && /^(?:show|visible|hide|hidden|quiet)$/i.test(parts[0])) {
        const wantVisible = /^(?:show|visible)$/i.test(parts[0]);
        if (cfg.provider === 'gemini' && !wantVisible) {
          push({
            type: 'warning',
            message: 'Gemini requires structured thinking enabled so thoughts do not leak into the text channel.',
          });
          return { handled: true };
        }
        cfg.thinkingVisible = wantVisible;
        if (agent && cfg.keys?.[cfg.provider]) {
          const { createProvider } = await import('../providers/index.js');
          agent.provider = createProvider(cfg);
        }
        refresh();
        push({
          type: 'notice',
          message: `thinking stream → ${wantVisible ? 'visible' : 'hidden'}`,
        });
        return { handled: true };
      }
      const nextThink = parseThinkBudget(parts[0]);
      if (nextThink === undefined) {
        push({
          type: 'warning',
          message: `invalid thinking budget "${parts[0]}" — expected off, auto, show, hide, or token count like 512, 2k, 8k`,
        });
        return { handled: true };
      }
      cfg.thinkBudget = nextThink;
      if (parts[1]) {
        const nextOut = parseOutBudget(parts[1], cfg.model?.maxOutput || 65536);
        if (nextOut === undefined) {
          push({ type: 'warning', message: `invalid output budget "${parts[1]}" — expected e.g. 4k, 16k, 64k` });
          return { handled: true };
        }
        cfg.maxTokens = nextOut;
      }
      const bridgeRes = sendBridgeControl(session, {
        action: 'set_budgets',
        thinkBudget: cfg.thinkBudget,
        maxTokens: cfg.maxTokens,
      });
      if (
        !session.bridgeLink &&
        !bridgeRes?.handledInStream &&
        agent?.busy &&
        agent.inThinkingPhase &&
        cfg.thinkBudget === 0
      ) {
        agent.actNow('');
      }
      refresh();
      push({
        type: 'notice',
        message: `budgets → think:${formatThinkBudget(cfg.thinkBudget)} · out:${formatTokens(cfg.maxTokens)}`,
      });
      return { handled: true };
    }

    case 'config': {
      const { formatThinkBudget } = await import('./budgets.js');
      const lines = [
        'Configuration',
        // Where a setting came from is half the answer whenever it is not what the
        // operator expected: settings.json is now the weakest layer, not the strongest,
        // and "model, from .env" vs "model, from settings.json" is the whole difference.
        `  provider       ${cfg.provider}${origin(cfg, 'DAVAI_PROVIDER')}`,
        `  model          ${cfg.model.id}${origin(cfg, 'DAVAI_MODEL')}${cfg.model.unverified ? ' (unverified — not in the local registry)' : ''}`,
        `  context limit  ${formatTokens(cfg.contextLimit)}`,
        `  thinking       ${cfg.thinkingVisible !== false ? 'visible' : 'hidden'}${origin(cfg, 'DAVAI_THINKING')}`,
        `  think budget   ${formatThinkBudget(cfg.thinkBudget)}`,
        `  max output     ${formatTokens(cfg.maxTokens)}`,
        `  effort         ${cfg.effort}`,
        `  compact at     ${Math.round(cfg.compactAt * 100)}%`,
        `  shell timeout  ${cfg.shellTimeout / 1000}s`,
        `  stream timeout ${cfg.streamTimeout / 1000}s`,
        `  code mode      ${cfg.codeMode ? 'on — tx sandbox enabled' : 'off'}${origin(cfg, 'DAVAI_CODE_MODE')}`,
        `  yolo           ${cfg.yolo ? 'on — shell auto-approved' : 'off'}`,
        `  prompts        ${describePrompts(cfg)}`,
        `  DAVAI_HOME     ${cfg.home}`,
        `  working dir    ${cfg.cwd}`,
        `  read-only dirs ${cfg.roDirs.length ? cfg.roDirs.join(', ') : '(none)'}`,
        `  .env loaded    ${cfg.envFiles.length ? cfg.envFiles.join(', ') : '(none)'}`,
        `  providers      ${describeKeys(cfg)}`,
        `  session name   ${session.name || log?.name ? `${session.name || log.name} (${session.tabTitle || log.tabTitle})` : '(unnamed)'}${origin(cfg, 'DAVAI_SESSION_NAME')}`,
        `  session        ${log.id} ${glyphs.arrow} ${log.dir}`,
      ];
      push({ type: 'info', text: lines.join('\n') });
      return { handled: true };
    }

    default:
      push({
        type: 'warning',
        message: `unknown command /${cmd} — try /help`,
      });
      return { handled: true };
  }
}
