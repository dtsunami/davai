/**
 * TUI entry. Kept separate from App.jsx so bin/davai.js can import it lazily —
 * React and Ink cost ~100ms to load, which headless mode should not pay.
 */
import { spawn } from 'node:child_process';
import { createSession } from '../session/bootstrap.js';
import { prepareTerminal, glyphs, formatTokens } from './theme.js';
import { registerJsx } from './jsx-register.js';
import { writeClipboard } from '../context/artifacts.js';

export function openBrowserUrl(target) {
  if (!target) return;
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', target], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
  }
}

export async function startTui({
  input,
  cwd,
  name,
  overrides,
  resume,
  acceptStalePrompts,
  web,
  bridgeLink = null,
}) {
  registerJsx();
  prepareTerminal();

  const [{ default: React }, { render }, { App }] = await Promise.all([
    import('react'),
    import('ink'),
    import('./App.jsx'),
  ]);

  const session = await createSession({ cwd, name, overrides, resume, acceptStalePrompts });
  if (bridgeLink) session.bridgeLink = bridgeLink;
  session.startSidecar = (opts = {}) => startSidecar(session, opts);
  session.openBrowserUrl = openBrowserUrl;
  const { log } = session;

  const writeOscTabTitle = (title) => {
    if (process.stdout.isTTY) {
      const safeTitle = String(title || 'davai').replace(/\p{Cc}+/gu, '');
      process.stdout.write(`\x1b]0;${safeTitle}\x07`);
    }
  };
  writeOscTabTitle(session.tabTitle);
  const unsubTabTitle = session.onNameChange?.(({ tabTitle }) => writeOscTabTitle(tabTitle));

  // Started before Ink renders, so a failed bind is a plain error rather than something
  // scribbled over a live frame.
  // DAVAI_WEB=true starts it without a flag; --web starts it regardless of the setting.
  const wantWeb = web || session.cfg.web?.enabled;
  const sidecar = wantWeb ? await startSidecar(session, web || {}) : null;

  // Put the sidecar URL — token included — on the clipboard before the banner shows it.
  // The banner already prints the same token, so this adds no exposure; it removes the
  // paste step, which is the whole point of reaching the UI from a phone.
  let urlCopied = false;
  if (sidecar) {
    try {
      await writeClipboard(sidecar.url);
      urlCopied = true;
    } catch {
      // No clipboard helper (pbcopy / wl-copy / xclip / clip.exe) on this box. The
      // banner line still shows the URL, so this degrades to manual copy.
    }
    if (web?.open) {
      try {
        openBrowserUrl(sidecar.url);
      } catch {
        /* browser opener optional */
      }
    }
  }

  banner(session, sidecar, urlCopied);

  // Enable DECSET 2004 bracketed paste so modern terminals (Windows Terminal, WezTerm,
  // iTerm2, xterm, Kitty) frame pastes in \x1b[200~ … \x1b[201~ regardless of chunking.
  if (process.stdout.isTTY) process.stdout.write('\x1b[?2004h');

  const instance = render(React.createElement(App, { session, initialInput: input }), {
    exitOnCtrlC: false,
  });

  log.flight?.mark('idle', { ui: 'tui', web: Boolean(sidecar) });

  const resetTerminalModes = () => {
    if (process.stdout.isTTY) process.stdout.write('\x1b[?2004l\x1b[?1000l\x1b[?1006l');
  };

  const onSignal = (sig) => {
    resetTerminalModes();
    log.flight?.note('signal', { signal: sig || 'SIGTERM' });
    log.close('signal');
    instance.unmount();
  };
  const onUncaught = (err) => {
    resetTerminalModes();
    log.flight?.crash('uncaughtException', err);
    log.event('crash', { kind: 'uncaughtException', message: err?.message, stack: err?.stack });
    if (!log.meta.endedAt) log.close('crash');
    process.stderr.write(`\n[davai crash — uncaughtException in session ${log.id}]\n${err?.stack || err}\n`);
    process.exit(1);
  };
  const onUnhandledRejection = (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    // Log as a durable breadcrumb instead of letting an unawaited rejection vanish
    // silently or kill the TUI with zero context in the session dir.
    log.flight?.crash('unhandledRejection', err);
    log.event('unhandled-rejection', { message: err.message, stack: err.stack });
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onUnhandledRejection);

  try {
    await instance.waitUntilExit();
  } finally {
    unsubTabTitle?.();
    resetTerminalModes();
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
    process.off('uncaughtException', onUncaught);
    process.off('unhandledRejection', onUnhandledRejection);
    if (session.sidecar) await session.sidecar.stop();
    else if (sidecar) await sidecar.stop();
    if (!log.meta.endedAt) log.close('exit');
  }

  const s = session.agent.stats;
  const cost = s.costUnknown ? 'cost n/a' : `${s.costEstimated ? '~' : ''}$${s.cost.toFixed(4)}`;
  process.stdout.write(
    `\n${s.turns} turns · ${s.ops} ops · ${cost} · session ${log.id}\n` +
      `${log.dir}\n`,
  );

  // Printed on the way out rather than buried in /events: an event that fired with
  // nothing listening is a wiring bug, and the whole point is that it is otherwise silent.
  const pending = session.agent.pendingEvents();
  if (pending.length) {
    const list = pending.map((p) => `${p.name}${p.declared ? '' : ' (undeclared)'} ×${p.count}`);
    process.stdout.write(
      `\u001b[33m${glyphs.warn} emitted with no listener: ${list.join(', ')}\u001b[0m\n`,
    );
  }
  return 0;
}

/**
 * Bring up the web sidecar alongside the REPL.
 *
 * The bus attaches to the agent, not to the TUI: both views are subscribers, and the
 * harness stays the single writer. The dispatcher is the same one App.jsx builds, so a
 * message typed in the browser takes the identical path through steering, commands,
 * pastes and image refs.
 */
export async function startSidecar(session, web = {}) {
  if (session.sidecar) return session.sidecar;
  const [{ SessionBus }, { createWebServer }, { createDispatcher }] = await Promise.all([
    import('../session/bus.js'),
    import('../server/http.js'),
    import('../session/dispatch.js'),
  ]);

  const bus = new SessionBus({ agent: session.agent, cfg: session.cfg });
  session.bus = bus;

  // A browser has no approval pane of its own until the request reaches it, and no
  // spinner to start; the bus carries both outward.
  const submit = createDispatcher({
    session,
    view: {
      // Tagged so the REPL can mirror it back into Ink: without that, a message typed
      // in the browser never appears in the terminal transcript at all.
      push: (entry) => bus.publish('transcript', { ...entry, origin: 'web' }),
      isBusy: () => bus.state.busy,
      // /context and /tps open a pane in the REPL; in a browser they switch tab. Without
      // this they were accepted and did nothing, which is worse than refusing them.
      setPane: (name) => bus.publish('pane', { pane: name }),
      // The model pane mutates cfg in place, so the browser needs to re-read it.
      refresh: () => bus.publish('session-changed', null),
    },
  });

  // Flags over config over defaults. cfg.web carries the DAVAI_WEB* values; `web` is
  // whatever the command line asked for, and an explicit flag always wins.
  const conf = session.cfg.web || {};
  let server;
  try {
    server = await createWebServer({
      session,
      bus,
      submit,
      port: web.port ?? conf.port ?? 7878,
      host: web.host || conf.host || '127.0.0.1',
      token: web.token ?? conf.token,
    }).listen();
  } catch (err) {
    bus.detach();
    if (session.bus === bus) delete session.bus;
    throw err;
  }

  let stopped = false;
  const handle = {
    server,
    bus,
    get url() {
      return server.url();
    },
    get baseUrl() {
      return server.baseUrl();
    },
    get token() {
      return server.token;
    },
    get port() {
      return server.port;
    },
    rotateToken(nextToken) {
      return server.rotateToken(nextToken);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await server.close();
      bus.detach();
      if (session.sidecar === handle) session.sidecar = null;
      if (session.bus === bus) delete session.bus;
    },
  };
  session.sidecar = handle;
  return handle;
}

function banner(session, sidecar, urlCopied) {
  const { cfg, sandbox } = session;
  const w = (s) => process.stdout.write(s + '\n');
  const dim = (s) => `\u001b[2m${s}\u001b[0m`;
  const cyan = (s) => `\u001b[36m${s}\u001b[0m`;
  const mag = (s) => `\u001b[35m${s}\u001b[0m`;

  w('');
  w(
    cyan('  davai') +
      dim('  agentic repl') +
      (session.name ? cyan(`  ${glyphs.bullet} ${session.tabTitle}`) : '') +
      (cfg.codeMode ? mag(`  ${glyphs.bullet} code mode (tx)`) : ''),
  );
  w(
    dim(
      `  ${cfg.provider}/${cfg.model.id}  ${formatTokens(cfg.contextLimit)} ctx` +
        (cfg.model.effort ? `  effort ${cfg.effort}` : '') +
        (cfg.model.unverified ? '  (unverified model)' : ''),
    ),
  );
  w(dim(`  write ${glyphs.arrow} ${sandbox.writeRoot}`));
  if (cfg.roDirs.length) w(dim(`  read  ${glyphs.arrow} + ${cfg.roDirs.join(', ')}`));
  if (cfg.codeMode) {
    w(mag(`  tx    ${glyphs.arrow} CoW JS REPL active (tx <code> or /tx · queued at turn boundaries)`));
  }
  if (cfg.yolo) {
    w(`\u001b[31m  ${glyphs.warn} yolo: shell commands run without approval\u001b[0m`);
  }
  if (session.resumed) {
    const r = session.resumed;
    w(
      dim(
        `  resumed ${r.id}: ${r.turns} turn(s), ${r.segments} segment(s)` +
          (r.omitted ? `, ${r.omitted} omitted` : '') +
          (r.recoveredStream ? ', recovered unfinished stream' : '') +
          (r.txStateKeys ? `, ${r.txStateKeys} tx state key(s)` : ''),
      ),
    );
  }
  // Printed before Ink draws, as plain lines, so a command in a warning (adopting an
  // ignored project setting) copies cleanly. Only the headline is coloured.
  for (const message of [...cfg.warnings, ...session.limitNotices]) {
    const [first, ...rest] = message.split('\n');
    w(`\u001b[33m  ${glyphs.warn} ${first}\u001b[0m`);
    for (const line of rest) w(`  ${line}`);
  }
  if (session.bridgeLink) {
    const bst = session.bridgeLink.status ? session.bridgeLink.status() : {};
    w(
      cyan(`  e2ee  ${glyphs.arrow} `) +
        dim(
          `${bst.gpuLabel || bst.gpu || 'modal'} (TP=${bst.tensorParallel || 1})` +
            `${bst.lora ? ` · ${bst.servingMerged ? 'merged' : 'lora'}:${bst.lora}` : ''}` +
            ` · X25519=${bst.workerPubKeyFp || 'ram'} · /bridge or ctrl+b`,
        ),
    );
  }
  if (sidecar) {
    // Printed with the token in it: this is the thing you paste into a phone, and the
    // alternative is making the operator assemble a URL from two lines of banner.
    w(dim(`  web ${glyphs.arrow} ${sidecar.url}${urlCopied ? ' · copied to clipboard' : ''}`));
  }
  w(
    dim(
      `  /help for commands · ctrl+g context · ctrl+a artifacts${session.bridgeLink ? ' · ctrl+b bridge' : ''} · esc cancel`,
    ),
  );
  w('');
}
