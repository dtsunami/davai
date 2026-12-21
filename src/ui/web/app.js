/**
 * The davai web client.
 *
 * Deliberately keyboard-first. A browser chat box is a worse driver than the REPL —
 * no history recall, no completion, mouse-dependent — so this keeps enter-to-send,
 * shift+enter for a newline, up-arrow history, tab completion and the same escape
 * and ctrl bindings. What it adds is what a terminal cannot do: real plots, a
 * filterable timeline, and a transcript you can scroll on a phone.
 *
 * No framework and no build step, matching the no-build-step rule in DAVAI.md.
 */

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const state = {
  token: '',
  seq: 0,
  es: null,
  busy: false,
  phase: 'idle', // 'idle' | 'thinking' | 'streaming' | 'ops' | 'compacting'
  turnStartedAt: 0,
  follow: true,
  followLockedOff: false,
  thinkExpanded: false,
  pendingApproval: null,
  history: [],
  histIdx: -1,
  draft: '',
  session: null,
  commands: [],
  filters: {},
  turnNo: 0,
  queuedSteers: 0,
  queuedTx: 0,
};

// --- transport ---

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${state.token}`,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

function connect() {
  if (state.es) state.es.close();
  // EventSource cannot set headers, so the token rides the query string here only.
  const url = `/api/events?token=${encodeURIComponent(state.token)}&since=${state.seq}`;
  const es = new EventSource(url);
  state.es = es;

  es.addEventListener('open', () => setConnected(true));
  es.addEventListener('error', () => setConnected(false));

  es.addEventListener('hello', (e) => {
    const d = JSON.parse(e.data);
    state.session = d;
    renderHeader(d);
    // The ring had already dropped events we never saw: stitching would silently lose
    // transcript, so say so rather than pretend continuity.
    if (d.gap) pushEntry({ type: 'warning', message: 'reconnected with a gap — some output was missed' });
    if (d.state) {
      state.busy = d.state.busy;
      if (d.state.busy) {
        state.turnStartedAt = state.turnStartedAt || Date.now();
        state.phase = d.state.live
          ? 'streaming'
          : d.state.status && d.state.status.startsWith('running ')
            ? 'ops'
            : 'thinking';
      } else {
        state.phase = 'idle';
      }
      setStatus(d.state.status);
      setBusy(d.state.busy);
      // live/thinking are not seeded from the snapshot: everything after `seq` is
      // replayed immediately below, and seeding would double the deltas we are about
      // to receive. A reconnect inside a gap loses the head of the turn, which the
      // gap warning already says.
    }
    state.seq = d.seq || state.seq;
    for (const p of d.pending || []) showApproval(p);
  });

  for (const type of EVENTS) {
    es.addEventListener(type, (e) => {
      if (e.lastEventId) state.seq = Number(e.lastEventId);
      handle(type, e.data ? JSON.parse(e.data) : null);
    });
  }
}

/**
 * REPL pane name -> this client's tab.
 *
 * `keys` maps to the models tab rather than one of its own: in the browser it is a
 * panel inside that tab, because enabling a provider and picking a model are the same
 * errand. `handle()` expands the panel as well, but the entry has to exist here —
 * test/webclient.test.js checks every setPane() name in commands.js is mapped, which
 * is what catches a pane that silently leaves an attached browser sitting on chat.
 */
// `keys` and `env` are panels inside the models tab rather than tabs of their own, so
// both map to 'models'; the branch in the pane handler also expands the right panel.
const PANE_TAB = {
  context: 'ctx',
  tx: 'tx',
  tps: 'perf',
  bridge: 'perf',
  model: 'models',
  artifacts: 'art',
  keys: 'models',
  env: 'models',
};

const EVENTS = [
  'thinking', 'text', 'turn-start', 'turn-end', 'ops-parsed', 'ops-result',
  'artifact', 'usage', 'error', 'warning', 'done', 'cancelled',
  'compact-start', 'compact-done', 'repair', 'nudge', 'retry',
  'steer-queued', 'steered', 'tx-queued', 'tx-applied',
  'approval-request', 'approval-resolved',
  'prompts-applied',
  // Not an agent event: the REPL's own transcript lines, mirrored by App.jsx so a
  // browser sees the operator's half of the conversation too.
  'transcript',
  // Commands that open a pane in the REPL, and config changes made from either view.
  'pane',
  'session-changed',
  'session-name',
];

// --- event handling ---

/**
 * Division of labour, and it matters:
 *
 *   `transcript` is the ONLY source of committed timeline entries. App.jsx mirrors every
 *   push — the user's lines, assistant turns, ops, ops results, warnings, notices,
 *   approvals, compactions — through the bus, so handling the agent events here as well
 *   printed everything twice. The agent events drive live state only: the streaming
 *   buffer, the status line, busy, and the perf meter.
 *
 *   The one entry this client commits itself is `thinking`, because the REPL discards
 *   working notes when the answer starts and a scrollable timeline can afford to keep
 *   them folded away.
 */
let live = '';
let thinking = '';

function handle(type, d) {
  switch (type) {
    case 'transcript':
      pushEntry(d);
      break;
    case 'pane':
      // The REPL's pane names, mapped onto this client's tabs. Every pane has one now,
      // so /model or ctrl+a in the terminal moves an attached browser with it.
      //
      // `keys` is the exception: it is not a tab here but a panel inside the models
      // tab, so /keys in the terminal opens that tab with the panel expanded. Routing
      // it through setTab('keys') would look for a #view-keys that does not exist.
      if (d.pane === 'keys') { setTab('models'); toggleKeys(true); }
      else if (d.pane === 'env') { setTab('models'); toggleEnv(true); }
      else if (PANE_TAB[d.pane]) setTab(PANE_TAB[d.pane]);
      else if (d.pane === null) setTab('chat');
      break;
    case 'session-name':
      if (d) {
        if (state.session) {
          state.session.sessionName = d.name || '';
          state.session.tabTitle = d.tabTitle || 'davai';
        }
        applySessionTitle(d.name || '', d.tabTitle || 'davai');
      }
      break;
    case 'session-changed':
      refreshSession();
      // A /model switch in the terminal moves the browser's catalog with it, so the
      // '● running' marker does not sit on a model the session stopped using.
      if (models.loaded) loadModels();
      if (currentTab === 'ctx') {
        loadCtxHistory();
        loadPrompts();
      }
      if (currentTab === 'tx') loadTx();
      break;
    case 'turn-start':
      live = ''; thinking = '';
      state.phase = 'thinking';
      state.turnStartedAt = Date.now();
      setLive(''); setThinking(''); setBusy(true); setStatus('thinking');
      // stats.turns is only re-read when a run finishes, so it is stale between the
      // steps of one run. Take whichever is further along.
      state.turnNo = Math.max(state.turnNo + 1, (state.session?.stats?.turns || 0) + 1);
      pushEntry({ type: 'turn-sep', n: state.turnNo });
      startLiveMeter();
      renderLiveControlBar();
      break;
    case 'thinking':
      state.phase = 'thinking';
      thinking += d; setThinking(thinking); meterChars(d.length);
      break;
    case 'text':
      // The answer has started, so the working notes have served their purpose — but
      // they are worth keeping, folded, in a timeline you can scroll.
      commitThinking();
      if (state.phase !== 'streaming') {
        state.phase = 'streaming';
        syncComposerState();
      }
      live += d; setLive(live); meterChars(d.length);
      break;
    case 'turn-end':
      commitThinking();
      live = '';
      // The committed assistant entry arrives separately over `transcript`; clearing the
      // live region on this frame rather than the next avoids the turn's last tokens
      // flickering below their own finished copy.
      setLive(''); setStatus(null); flushPaint();
      renderLiveControlBar();
      break;
    case 'ops-parsed':
      state.phase = 'ops';
      setStatus(`running ${d.length} op${d.length > 1 ? 's' : ''}`);
      syncComposerState();
      renderLiveControlBar();
      break;
    case 'ops-result':
      setStatus(null);
      renderLiveControlBar();
      if (currentTab === 'tx') loadTx();
      break;
    case 'done':
    case 'cancelled':
      commitThinking();
      live = '';
      state.phase = 'idle';
      setLive(''); setBusy(false); setStatus(null); flushPaint();
      stopLiveMeter();
      renderLiveControlBar();
      refreshSession();
      refreshPerf();
      if (currentTab === 'tx') loadTx();
      break;
    case 'error':
      commitThinking();
      live = '';
      state.phase = 'idle';
      setLive(''); setBusy(false); setStatus(null); flushPaint();
      stopLiveMeter();
      renderLiveControlBar();
      break;
    case 'steer-queued':
      state.queuedSteers = d.queued || 0;
      renderQueue();
      break;
    case 'steered':
      state.queuedSteers = 0;
      renderQueue();
      break;
    case 'tx-queued':
      state.queuedTx = d.queued || 0;
      renderQueue();
      if (currentTab === 'tx') loadTx();
      break;
    case 'tx-applied':
      state.queuedTx = 0;
      renderQueue();
      refreshSession();
      if (currentTab === 'tx') loadTx();
      break;
    case 'prompts-applied':
      // The staged edit landed. Re-read the panel so "pending" clears and the live
      // prompt shown is the one actually in force.
      loadPrompts();
      refreshSession();
      break;
    case 'compact-start':
      setStatus('compacting context');
      break;
    case 'compact-done':
      setStatus(null);
      break;
    case 'usage':
      renderStats(d);
      break;
    case 'artifact':
      // The transcript entry carries the announcement; this keeps the tab in step so a
      // new artifact is there when it is opened.
      if (currentTab === 'art') loadArtifacts();
      break;
    case 'approval-request':
      showApproval(d);
      break;
    case 'approval-resolved':
      hideApproval(d.id);
      break;
    default:
      break;
  }
}

function commitThinking() {
  if (!thinking) return;
  pushEntry({ type: 'thinking', text: thinking });
  thinking = '';
  setThinking('');
  // The block just moved into the transcript, so the live region must be empty on this
  // frame rather than the next one — otherwise a pending paint redraws the notes we have
  // already committed and they appear twice until the following delta.
  flushPaint();
}

// --- timeline ---

/** Entry type -> filter group. Five groups is as many as a chip row can carry usefully. */
const KIND = {
  user: 'msg',
  assistant: 'msg',
  thinking: 'think',
  ops: 'ops',
  'ops-result': 'ops',
  'tx-eval': 'ops',
  notice: 'note',
  info: 'note',
  compact: 'note',
  approval: 'note',
  artifact: 'note',
  warning: 'err',
  error: 'err',
  'turn-sep': 'sep',
};
const FILTERS = ['msg', 'think', 'ops', 'note', 'err'];

const transcript = () => $('transcript');
const scroller = () => $('scroll');

let programmaticScrollAt = 0;
let thinkingScrollPaused = false;

function scrollChatToBottom() {
  const box = scroller();
  if (!box) return;
  programmaticScrollAt = Date.now();
  box.scrollTop = box.scrollHeight;
}

function updateFollowUi() {
  const btn = $('follow-btn');
  if (btn) {
    btn.setAttribute('aria-pressed', String(Boolean(state.follow)));
    btn.classList.toggle('live-follow', Boolean(state.follow && state.busy));
    btn.textContent = state.follow
      ? state.busy
        ? '↓ following'
        : '↓ follow'
      : state.followLockedOff
        ? '⏸ follow off'
        : '↓ follow';
  }
  const pill = $('follow-pill');
  if (!pill) return;
  if (state.follow || currentTab !== 'chat') {
    pill.hidden = true;
    return;
  }
  const box = scroller();
  const awayFromBottom = box ? box.scrollHeight - box.scrollTop - box.clientHeight > 32 : false;
  if (!awayFromBottom && !state.busy) {
    pill.hidden = true;
    return;
  }
  pill.hidden = false;
  pill.classList.toggle('active-stream', Boolean(state.busy));
  if (state.busy) {
    if (thinking) {
      const est = Math.max(1, Math.ceil(thinking.length / 3.8));
      pill.textContent = `↓ follow live · thinking ~${fmtTokens(est)} tok`;
    } else if (state.phase === 'thinking') {
      pill.textContent = '↓ follow live · deliberating…';
    } else if (perf.liveTps > 0) {
      pill.textContent = `↓ follow live · ${perf.liveTps.toFixed(0)} tok/s`;
    } else {
      pill.textContent = '↓ follow live stream';
    }
  } else {
    pill.textContent = '↓ jump to latest';
  }
}

function setFollow(on, { locked = false } = {}) {
  state.follow = Boolean(on);
  state.followLockedOff = !on && Boolean(locked);
  if (state.follow) {
    thinkingScrollPaused = false;
    const th = $('thinking');
    if (th && !th.hidden) th.scrollTop = th.scrollHeight;
    scrollChatToBottom();
  }
  updateFollowUi();
}

function toggleFollow() {
  if (state.follow) setFollow(false, { locked: true });
  else setFollow(true, { locked: false });
}

function pushEntry(entry) {
  if (!entry || !entry.type) return;
  const node = renderEntry(entry);
  if (!node) return;
  node.dataset.kind = KIND[entry.type] || 'note';
  node.title = new Date().toLocaleTimeString();
  transcript().appendChild(node);
  if (state.follow) scrollChatToBottom();
  else updateFollowUi();
}

/** A <details> entry: native collapse, keyboard accessible, no state of our own. */
function fold(cls, summary, open) {
  const d = el('details', `entry ${cls}`);
  d.open = Boolean(open);
  d.appendChild(el('summary', null, summary));
  return d;
}

function renderEntry(e) {
  switch (e.type) {
    case 'turn-sep': {
      const n = el('div', 'entry sep');
      n.appendChild(el('span', null, `turn ${e.n || ''}`.trim()));
      return n;
    }

    case 'thinking': {
      const chars = e.text.length;
      const d = fold('think', `thinking · ${chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : chars} chars`, false);
      d.appendChild(el('pre', null, e.text));
      return d;
    }

    case 'ops': {
      const ops = e.ops || [];
      const head = `${ops.length} op${ops.length === 1 ? '' : 's'} · ${ops.map(opLabel).slice(0, 2).join(', ')}${ops.length > 2 ? ' …' : ''}`;
      const d = fold('ops', head, ops.length <= 5);
      for (const op of ops) {
        d.appendChild(el('div', 'op-line', opLabel(op)));
        if (op.op === 'tx' && op.code) d.appendChild(el('pre', null, op.code));
      }
      return d;
    }

    case 'ops-result': {
      const out = e.outcome || {};
      const ok = out.status === 'ok';
      const rows = ok ? (out.results || []).filter((r) => r.result && MUTATING.has(r.op)) : out.errors || [];
      const tail =
        out.status === 'plan-failed'
          ? 'nothing was applied'
          : rows.some((err) => err.op === 'shell')
            ? 'stopped at the shell op; earlier file changes kept'
            : 'changes rolled back';
      const head = ok
        ? `✓ applied · ${rows.length || (out.results || []).length} result${rows.length === 1 ? '' : 's'}`
        : `✗ ${rows.length} error${rows.length === 1 ? '' : 's'} — ${tail}`;
      const d = fold(`opsres ${ok ? 'ok' : 'fail'}`, head, !ok);
      if (ok) {
        for (const r of rows) {
          d.appendChild(el('div', 'op-ok', summarize(r)));
          if (r.op === 'tx' && r.result) {
            if (r.result.logs?.length) d.appendChild(el('pre', null, `logs:\n${r.result.logs.join('\n')}`));
            if (r.result.output !== undefined) d.appendChild(el('pre', null, `return:\n${r.result.output}`));
          }
        }
        if (!rows.length) d.appendChild(el('div', 'op-ok', 'read-only batch'));
      } else {
        for (const err of rows) d.appendChild(el('div', 'op-fail', `[${err.index}] ${err.op}: ${err.message}`));
      }
      return d;
    }

    case 'tx-eval': {
      const it = e.entry || {};
      const ok = Boolean(it.ok);
      const head = ok
        ? `✓ tx (operator) · ${it.changes?.length ? `${it.changes.length} file(s) modified (${it.opsCount || 0} fs ops)` : `${it.opsCount || 0} fs ops (read-only)`} · added to context`
        : `✗ tx (operator) — ${it.error || 'failed'}`;
      const d = fold(`opsres ${ok ? 'ok' : 'fail'}`, head, true);
      if (it.code) d.appendChild(el('pre', null, it.code));
      if (ok) {
        for (const c of it.changes || []) {
          d.appendChild(el('div', 'op-ok', `${c.path} ${c.action} (${c.delta >= 0 ? '+' : ''}${c.delta} lines)`));
        }
        if (it.logs?.length) d.appendChild(el('pre', null, `logs:\n${it.logs.join('\n')}`));
        if (it.output !== undefined) d.appendChild(el('pre', null, `→ ${it.output}`));
      }
      return d;
    }

    case 'compact': {
      const d = fold('note', `compacted · freed ~${e.freed || 0} tokens`, false);
      for (const a of e.actions || []) d.appendChild(el('div', null, a));
      return d;
    }

    case 'approval': {
      const n = el('div', `entry ${e.allowed ? 'ok-line' : 'warning'}`);
      n.textContent = `${e.allowed ? '✓' : '✗'} shell ${
        e.allowed ? (e.auto ? 'auto-approved (yolo)' : 'approved') : 'denied'
      }: ${e.edited || e.cmd || ''}`;
      return n;
    }

    case 'artifact': {
      const it = e.item || {};
      const n = el('div', 'entry artifact');
      n.appendChild(document.createTextNode(`artifact #${it.n} (${it.lang || '?'}, ${it.lines || 0} lines) `));
      const b = el('button', 'chip', 'open');
      b.onclick = () => setTab('art');
      n.appendChild(b);
      return n;
    }

    case 'error': {
      if (!e.detail) {
        const n = el('div', 'entry error');
        n.textContent = e.message || 'error';
        return n;
      }
      const d = fold('error', e.message || 'error', false);
      d.appendChild(el('pre', null, e.detail));
      return d;
    }

    case 'assistant': {
      const n = el('div', 'entry assistant');
      n.textContent = e.text || '';
      if (e.cancelled) n.appendChild(el('div', 'warning', '⚠ cancelled mid-turn'));
      return n;
    }

    case 'info': {
      const n = el('div', 'entry info');
      n.textContent = e.text || '';
      return n;
    }

    default: {
      const n = el('div', `entry ${e.type}`);
      n.textContent = e.text || e.message || '';
      return n;
    }
  }
}

const MUTATING = new Set(['write', 'replace', 'delete', 'move', 'tx', 'shell', 'session.name']);

function opLabel(op) {
  switch (op.op) {
    case 'shell': return `shell: ${op.cmd}`;
    case 'tx': return `tx: ${op.description || `${(op.code || '').split('\n').length} line(s) JS`}`;
    case 'move': return `move: ${op.from} → ${op.to}`;
    case 'grep':
    case 'glob': return `${op.op}: "${op.pattern}" in ${op.path}`;
    case 'read': return `read: ${op.path}${op.lines ? ` [${op.lines[0]}-${op.lines[1]}]` : ''}`;
    case 'session.name': return `session.name: ${op.name || '(clear)'}`;
    default: return `${op.op}: ${op.path || ''}`;
  }
}

function summarize(r) {
  const x = r.result || {};
  switch (r.op) {
    case 'write': return `${x.path} ${x.action} (${x.lines} lines)`;
    case 'replace': return `${x.path} edited (${x.delta >= 0 ? '+' : ''}${x.delta} lines)`;
    case 'delete': return `${x.path} deleted`;
    case 'move': return `${x.from} → ${x.to}`;
    case 'tx': return x.changes?.length ? `tx: ${x.changes.length} file(s) modified (${x.opsCount} fs ops)` : `tx: ${x.opsCount || 0} fs ops (read-only)`;
    case 'shell': return `$ ${x.cmd} (exit ${x.exitCode}, ${x.durationMs}ms)`;
    case 'session.name': return x.name ? `session named "${x.name}" (${x.tabTitle})` : `session name cleared (${x.tabTitle || 'davai'})`;
    default: return `${r.op} ${x.path || 'ok'}`;
  }
}

// --- filters ---

function loadFilters() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('davai-filters')) || {}; } catch { /* first run */ }
  state.filters = Object.fromEntries(FILTERS.map((k) => [k, saved[k] !== false]));
}

function applyFilters() {
  const t = transcript();
  for (const k of FILTERS) {
    t.classList.toggle(`hide-${k}`, !state.filters[k]);
    const chip = $(`f-${k}`);
    if (chip) chip.setAttribute('aria-pressed', String(Boolean(state.filters[k])));
  }
  // The live thinking box lives outside the transcript, so it needs telling separately.
  $('thinking').classList.toggle('filtered', !state.filters.think);
  $('thinking-bar').classList.toggle('filtered', !state.filters.think);
  try { localStorage.setItem('davai-filters', JSON.stringify(state.filters)); } catch { /* private mode */ }
}

function toggleFilter(kind) {
  state.filters[kind] = !state.filters[kind];
  applyFilters();
}

function setFoldAll(open) {
  for (const d of transcript().querySelectorAll('details.entry')) d.open = open;
}

// --- live region ---
//
// Deltas arrive faster than a screen refreshes — a fast model is several hundred events
// a second — and each one of these writes forces layout and a paint of a growing block.
// Painting per token is strictly wasted work: coalesce onto an animation frame so the
// cost is one reflow per displayed frame no matter how fast the tokens land. The REPL
// does the same thing with FRAME_MS in App.jsx, for the same reason.

const pendingPaint = { live: null, thinking: null };
let paintFrame = null;

function schedulePaint() {
  if (paintFrame) return;
  paintFrame = requestAnimationFrame(() => {
    paintFrame = null;
    let grew = false;
    if (pendingPaint.live !== null) {
      const text = pendingPaint.live;
      pendingPaint.live = null;
      const n = $('live');
      n.textContent = text;
      n.hidden = !text;
      if (text) grew = true;
    }
    if (pendingPaint.thinking !== null) {
      const text = pendingPaint.thinking;
      pendingPaint.thinking = null;
      paintThinkingDom(text);
      if (text) grew = true;
    }
    renderLiveControlBar();
    if (grew) {
      if (state.follow) scrollChatToBottom();
      else updateFollowUi();
    }
  });
}

function renderLiveControlBar() {
  const bar = $('thinking-bar');
  const dot = $('thinking-phase-dot');
  const meta = $('thinking-meta');
  const gauge = $('thinking-gauge');
  const fill = $('thinking-gauge-fill');
  const exp = $('think-expand');
  const actBtn = $('act-now');

  if (!state.busy && !thinking && !live) {
    bar.hidden = true;
    gauge.hidden = true;
    exp.hidden = true;
    return;
  }

  bar.hidden = false;
  const tb = state.session?.thinkBudget;
  const hasCap = typeof tb === 'number' && tb > 0;
  const elapsedSec = state.turnStartedAt ? ((Date.now() - state.turnStartedAt) / 1000).toFixed(1) : null;

  if (thinking) {
    dot.className = 'phase-dot';
    const est = Math.max(1, Math.ceil(thinking.length / 3.8));
    meta.textContent =
      `thinking · ~${fmtTokens(est)}/${fmtThinkBudget(tb)} tok` +
      (elapsedSec ? ` · ${elapsedSec}s` : '');
    gauge.hidden = false;
    const ratio = hasCap ? Math.min(1, est / tb) : Math.min(1, est / 4096);
    fill.style.width = `${Math.round(ratio * 100)}%`;
    fill.className = hasCap && ratio >= 0.85 ? 'hot' : hasCap && ratio >= 0.65 ? 'warn' : '';
    exp.hidden = thinking.length < 300;
    exp.textContent = state.thinkExpanded ? 'clamp' : 'expand';
    actBtn.hidden = false;
  } else if (state.phase === 'thinking' && !live) {
    dot.className = 'phase-dot';
    const hiddenNote = state.session?.thinkingVisible === false ? ' (stream hidden)' : '';
    meta.textContent =
      `deliberating${hiddenNote} · think:${fmtThinkBudget(tb)}` +
      (elapsedSec ? ` · ${elapsedSec}s` : '');
    gauge.hidden = true;
    exp.hidden = true;
    actBtn.hidden = false;
  } else if (state.phase === 'ops') {
    dot.className = 'phase-dot ops';
    meta.textContent = $('status').textContent || 'running ops…';
    gauge.hidden = true;
    exp.hidden = true;
    actBtn.hidden = true;
  } else {
    dot.className = 'phase-dot streaming';
    const est = Math.max(1, Math.ceil((live || '').length / 3.8));
    const rate = perf.liveTps > 0 ? ` · ${perf.liveTps.toFixed(0)} tok/s` : '';
    meta.textContent = `streaming · ~${fmtTokens(est)} tok${rate}`;
    gauge.hidden = true;
    exp.hidden = true;
    actBtn.hidden = false;
  }
}

function paintThinkingDom(text) {
  const n = $('thinking');
  n.textContent = text;
  n.hidden = !text;
  n.classList.toggle('expanded', Boolean(state.thinkExpanded));
  if (!text) {
    thinkingScrollPaused = false;
  } else if (state.follow && !thinkingScrollPaused) {
    n.scrollTop = n.scrollHeight;
  }
  renderLiveControlBar();
}

function setLive(text) {
  pendingPaint.live = text;
  schedulePaint();
}

function setThinking(text) {
  pendingPaint.thinking = text;
  schedulePaint();
}

/**
 * Force any coalesced text out now. Needed wherever the next statement depends on the
 * DOM being current — committing the thinking block, or ending a turn — because a frame
 * that has not fired yet would otherwise overwrite what came after it.
 */
function flushPaint() {
  if (!paintFrame) return;
  cancelAnimationFrame(paintFrame);
  paintFrame = null;
  if (pendingPaint.live !== null) {
    const n = $('live');
    n.textContent = pendingPaint.live;
    n.hidden = !pendingPaint.live;
    pendingPaint.live = null;
  }
  if (pendingPaint.thinking !== null) {
    paintThinkingDom(pendingPaint.thinking);
    pendingPaint.thinking = null;
  }
  renderLiveControlBar();
}

function setStatus(text) {
  const n = $('status');
  n.textContent = text || '';
  n.hidden = !text;
  if (text && state.follow) scrollChatToBottom();
}

function syncComposerState() {
  const busy = state.busy;
  const inDeliberation = busy && state.phase === 'thinking' && !live;
  const draft = ($('input')?.value || '').trim();
  const bang = draft.startsWith('!') && draft.length > 1;

  $('cancel').hidden = !busy;
  $('interrupt-steer').hidden = !busy || inDeliberation;

  if (!busy) {
    $('send').textContent = 'send';
    $('input').placeholder = 'message, or / for commands — enter sends, shift+enter newline';
  } else if (inDeliberation) {
    $('send').textContent = 'steer now';
    $('input').placeholder = 'steer & cut <think> immediately — enter interrupts thinking';
  } else {
    $('send').textContent = bang ? 'interrupt!' : 'steer';
    $('input').placeholder =
      'steer next step — enter queues (! prefix or ctrl+enter interrupts now)';
  }
  updateFollowUi();
}

function setBusy(busy) {
  state.busy = busy;
  if (!busy) state.phase = 'idle';
  else if (state.phase === 'idle') state.phase = 'thinking';
  syncComposerState();
  renderLiveControlBar();
}

function setConnected(on) {
  $('conn').classList.toggle('on', on);
  $('conn').title = on ? 'connected' : 'disconnected';
}

function renderQueue() {
  const parts = [];
  if (state.queuedTx) {
    parts.push(`${state.queuedTx} tx snippet${state.queuedTx > 1 ? 's' : ''}`);
  }
  if (state.queuedSteers) {
    parts.push(`${state.queuedSteers} steer${state.queuedSteers > 1 ? 's' : ''}`);
  }
  const q = $('queue');
  q.hidden = parts.length === 0;
  q.textContent = parts.length
    ? `${parts.join(' + ')} queued — applied atomically at the next turn boundary`
    : '';
}

// --- header / thinking controls / stats ---

const THINK_LADDER = [0, 512, 1024, 2048, 4096, 8192, 16384, 32768, null];
const EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const OUT_LADDER = [4096, 8192, 16384, 32768, 65536, 131072];

function fmtThinkBudget(tb) {
  if (tb === 0) return 'off';
  if (tb == null || !Number.isFinite(tb)) return 'auto';
  return fmtTokens(tb);
}

function renderThinkPop() {
  const pop = $('think-pop');
  if (!pop || pop.hidden || !state.session) return;
  const d = state.session;
  const visBtn = $('tp-vis');
  const isGemini = d.provider === 'gemini';
  const visible = d.thinkingVisible !== false;
  visBtn.textContent = isGemini ? 'stream: on (gemini)' : `stream: ${visible ? 'visible' : 'hidden'}`;
  visBtn.setAttribute('aria-pressed', String(visible));
  visBtn.disabled = isGemini;

  const tBox = $('tp-think-steps');
  tBox.innerHTML = '';
  for (const step of THINK_LADDER) {
    const label = fmtThinkBudget(step);
    const b = el('button', 'chip', label);
    const active = step === null ? d.thinkBudget == null : d.thinkBudget === step;
    b.setAttribute('aria-pressed', String(active));
    b.onclick = () => updateBudget({ thinkBudget: step === null ? 'auto' : step });
    tBox.appendChild(b);
  }

  const effRow = $('tp-effort-row');
  const effBox = $('tp-efforts');
  effBox.innerHTML = '';
  if (d.effortSupported === false && !d.effort) {
    effRow.hidden = true;
  } else {
    effRow.hidden = false;
    for (const eff of EFFORT_LADDER) {
      const b = el('button', 'chip', eff);
      b.setAttribute('aria-pressed', String(d.effort === eff));
      b.onclick = () => updateBudget({ effort: eff });
      effBox.appendChild(b);
    }
  }

  const oBox = $('tp-out-steps');
  oBox.innerHTML = '';
  const cap = Number(d.maxOutput) || 65536;
  const steps = [...new Set([...OUT_LADDER.filter((x) => x <= cap), cap])].sort((a, b) => a - b);
  for (const val of steps) {
    const b = el('button', 'chip', fmtTokens(val));
    b.setAttribute('aria-pressed', String(d.maxTokens === val));
    b.onclick = () => updateBudget({ maxTokens: val });
    oBox.appendChild(b);
  }
}

async function updateBudget(payload) {
  try {
    const r = await api('/api/budget', payload);
    if (state.session) {
      state.session.thinkBudget = r.thinkBudget;
      state.session.maxTokens = r.maxTokens;
      if (r.effort !== undefined) state.session.effort = r.effort;
      if (r.thinkingVisible !== undefined) state.session.thinkingVisible = r.thinkingVisible;
      renderHeader(state.session);
      renderLiveControlBar();
    }
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  }
}

function toggleThinkPop(open) {
  const pop = $('think-pop');
  const next = open ?? pop.hidden;
  pop.hidden = !next;
  if (next) {
    closePop();
    renderThinkPop();
  }
}

function applySessionTitle(name, explicitTabTitle) {
  const clean = String(name || '').replace(/^(?:davai|baffle)-/i, '').trim();
  const tabTitle = explicitTabTitle || (clean ? `davai-${clean}` : 'davai');
  document.title = tabTitle;
  $('tab-name-label').textContent = clean ? tabTitle : 'davai';
}

function openTabNameEditor() {
  $('tab-name-btn').hidden = true;
  $('tab-name-edit').hidden = false;
  const inp = $('tab-name-input');
  inp.value = state.session?.sessionName || '';
  inp.focus();
  inp.select();
}

function closeTabNameEditor() {
  $('tab-name-edit').hidden = true;
  $('tab-name-btn').hidden = false;
}

async function saveTabNameEditor() {
  const raw = $('tab-name-input').value.trim();
  closeTabNameEditor();
  try {
    const r = await api('/api/name', { name: raw });
    if (state.session) {
      state.session.sessionName = r.name || '';
      state.session.tabTitle = r.tabTitle || 'davai';
    }
    applySessionTitle(r.name || '', r.tabTitle || 'davai');
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  }
}

function renderHeader(d) {
  applySessionTitle(d.sessionName || '', d.tabTitle || 'davai');
  $('model').textContent = `${d.provider}/${d.model}`;
  $('cwd').textContent = d.cwd || '';
  $('codemode-badge').hidden = !d.codeMode;
  const effPart = d.effort ? ` · ${d.effort}` : '';
  const outPart = d.maxTokens ? ` · out:${fmtTokens(d.maxTokens)}` : '';
  const visPart = d.thinkingVisible === false ? ' (hidden)' : '';
  $('budget-chip').textContent = `think:${fmtThinkBudget(d.thinkBudget)}${visPart}${effPart}${outPart}`;
  if (d.stats) renderStats({ ...d.stats, total: d.stats.cost });
  if (d.yolo) $('model').style.color = 'var(--red)';
  renderThinkPop();
}

function renderStats(u) {
  const s = state.session?.stats || {};
  const cost = u.total ?? s.cost ?? 0;
  $('stats').textContent = `${s.turns || 0}t · ${s.ops || 0}ops · $${Number(cost).toFixed(4)}`;
}

async function refreshSession() {
  try {
    const d = await api('/api/session');
    state.session = d;
    renderHeader(d);
    renderContext(d.context);
    if (currentTab === 'perf') drawPane();
  } catch { /* the stream reports connection trouble already */ }
}

// --- context view ---

const ctx = {
  rows: [],
  sel: new Set(),
  growthChart: null,
  busy: false,
  history: { points: [], limit: null, compactAt: null },
  prompts: null,
};

function renderContext(d) {
  if (!d) return;
  ctx.rows = d.rows || [];
  // Auto-compaction can remove a segment while this tab is open. A selection left
  // pointing at it said "3 selected" over two checkboxes, and summarize sent ids the
  // server would silently skip.
  const present = new Set(ctx.rows.map((r) => Number(r.id)));
  for (const id of [...ctx.sel]) if (!present.has(id)) ctx.sel.delete(id);
  const pct = Math.round((d.usage || 0) * 100);
  const meter = $('ctx-meter');
  meter.innerHTML = '';
  const bar = el('i');
  bar.style.width = `${Math.min(100, pct)}%`;
  if (pct > 80) bar.className = 'hot';
  else if (pct > 60) bar.className = 'warn';
  meter.appendChild(bar);

  const t = $('ctx-table');
  t.innerHTML = '';
  const head = el('tr');
  head.appendChild(el('td', 'ctx-sel'));
  head.appendChild(el('td', null, `segment — ${fmtTokens(d.tokens)} / ${fmtTokens(d.limit)} (${pct}%)`));
  head.appendChild(el('td', 'n', 'tokens'));
  head.appendChild(el('td', 'n', '%'));
  head.appendChild(el('td', 'ctx-act'));
  t.appendChild(head);

  for (const r of ctx.rows) {
    const tr = el('tr');
    const id = Number(r.id);
    const structural = id === 0 || r.type === 'grounding';

    const selCell = el('td', 'ctx-sel');
    const droppable = !structural && !r.pinned;
    if (droppable) {
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = ctx.sel.has(id);
      cb.onchange = () => toggleCtxSelect(id, cb.checked);
      selCell.appendChild(cb);
    }
    tr.appendChild(selCell);

    tr.appendChild(el('td', null, `${r.pinned ? '📌 ' : ''}${r.label}`));

    tr.appendChild(el('td', 'n', fmtTokens(r.tokens)));
    tr.appendChild(el('td', 'n', `${r.pct.toFixed(1)}%`));

    const act = el('td', 'ctx-act');
    const pinBtn = el('button', 'chip plain', r.pinned ? 'unpin' : 'pin');
    pinBtn.disabled = structural;
    pinBtn.onclick = () => ctxAction('/api/context/pin', { id, pinned: !r.pinned });
    act.appendChild(pinBtn);

    const viewBtn = el('button', 'chip plain', 'view');
    viewBtn.onclick = () => viewSegment(id);
    act.appendChild(viewBtn);

    if (droppable) {
      const dropBtn = el('button', 'chip no', 'drop');
      dropBtn.onclick = async () => {
        await ctxAction('/api/context/drop', { id });
        ctx.sel.delete(id);
      };
      act.appendChild(dropBtn);
    }
    tr.appendChild(act);
    t.appendChild(tr);
  }

  updateCtxSelectAll();
}

const fmtTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n ?? 0));

function updateCtxSelectAll() {
  const boxes = [...document.querySelectorAll('#ctx-table input[type="checkbox"]')];
  const s = boxes.filter((b) => b.checked).length;
  $('ctx-select-all').checked = boxes.length > 0 && s === boxes.length;
  $('ctx-sel-count').textContent = s ? `${s} selected` : '';
  // `ctx.busy` wins: a re-render triggered by the refresh inside ctxAction would
  // otherwise re-enable the button while the request it belongs to is still open.
  $('ctx-summarize').disabled = s === 0 || ctx.busy;
}

function toggleCtxSelect(id, checked) {
  const n = Number(id);
  if (checked) ctx.sel.add(n);
  else ctx.sel.delete(n);
  updateCtxSelectAll();
}

function selectAllCtx(on) {
  for (const cb of document.querySelectorAll('#ctx-table input[type="checkbox"]')) cb.checked = on;
  ctx.sel.clear();
  if (on) {
    for (const r of ctx.rows) {
      if (Number(r.id) !== 0 && r.type !== 'grounding' && !r.pinned) ctx.sel.add(Number(r.id));
    }
  }
  updateCtxSelectAll();
}

/**
 * Both reshaping actions are long, async and mutually exclusive on the server, which
 * answers 409 for the loser. Disabling the buttons for the duration turns a race the
 * operator can lose into one they cannot start: double-clicking "compact now" over a
 * slow summarizer was the easy way to provoke it.
 */
async function withCtxBusy(label, fn) {
  if (ctx.busy) return;
  ctx.busy = true;
  const summ = $('ctx-summarize');
  const comp = $('ctx-compact');
  const was = comp.textContent;
  summ.disabled = true;
  comp.disabled = true;
  comp.textContent = `${label}…`;
  try {
    await fn();
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  } finally {
    ctx.busy = false;
    comp.disabled = false;
    comp.textContent = was;
    updateCtxSelectAll();
  }
}

async function summarizeSelected() {
  const ids = [...ctx.sel];
  if (!ids.length) return;
  await withCtxBusy('summarizing', async () => {
    await ctxAction('/api/context/summarize', { ids });
    ctx.sel.clear();
    updateCtxSelectAll();
  });
}

async function compactNow() {
  await withCtxBusy('compacting', () => ctxAction('/api/compact', {}));
}

/** One mutation, then re-read everything this tab draws. */
async function ctxAction(path, body) {
  await api(path, body);
  await refreshSession();
  await loadCtxHistory();
}

async function loadPrompts() {
  try {
    ctx.prompts = await api('/api/prompts');
    renderPrompts(ctx.prompts);
  } catch (e) {
    // Visible rather than silent: an empty box reads as "no prompts", which is the
    // opposite of what this section is for.
    const box = $('ctx-prompts');
    box.innerHTML = '';
    box.hidden = false;
    box.appendChild(el('div', 'muted', `prompts unavailable: ${e.message}`));
  }
}

/**
 * The prompt panel: what is in force, what is on disk, and the editor.
 *
 * Save and apply are deliberately two buttons. Save is a filesystem write and is always
 * available, including mid-turn — the whole reason the server decouples them is so the
 * editor stays usable while the model is working. Apply changes the cached prefix, so it
 * is queued to a step boundary and costs the next turn its prompt cache. A single
 * "save" button that did both would hide a real price behind a routine action.
 */
function renderPrompts(d) {
  const box = $('ctx-prompts');
  box.innerHTML = '';
  if (!d || !d.system) { box.hidden = true; return; }
  box.hidden = false;

  const layers = el('div', 'prompt-layers');
  // `layers` is keyed by prompt name (preamble: 'home', protocol: 'default', ...);
  // show the non-default ones so the operator sees which files overrode the built-ins.
  for (const [key, layer] of Object.entries(d.layers || {})) {
    if (layer === 'default') continue;
    layers.appendChild(el('span', 'tag', `${key}: ${layer}`));
    layers.lastChild.title = `${key} comes from ${(d.sources || {})[key] || layer}`;
  }
  const cmActive = Boolean(state.session?.codeMode);
  const cmTag = el('span', cmActive ? 'live-tag' : 'muted', cmActive ? '● codeMode (tx): active in prompt' : '○ codeMode (tx): off');
  layers.appendChild(cmTag);
  box.appendChild(layers);

  // Saved-but-not-live. Without this the editor and the session disagree silently,
  // which is the exact failure the save/apply split exists to make visible.
  const rows = d.editable?.prompts || [];
  const dirty = rows.filter((r) => r.dirty);
  if (dirty.length || d.pendingApply) {
    const bar = el('div', 'prompt-pending');
    bar.appendChild(
      el(
        'span',
        null,
        d.pendingApply
          ? 'prompt changes are queued — they apply at the next step boundary'
          : `${dirty.map((r) => r.key).join(', ')} saved but not live`,
      ),
    );
    if (!d.pendingApply) {
      const apply = el('button', 'chip', 'apply');
      apply.title = 'rebuilds the system prompt; the next turn pays full input price';
      apply.onclick = () => applyPrompts();
      bar.appendChild(apply);
    }
    box.appendChild(bar);
  }

  if (d.agents?.length) {
    const ag = el('div', 'prompt-sources');
    for (const a of d.agents) {
      ag.appendChild(
        el(
          'div',
          a.truncated ? 'hot-text' : null,
          `${a.source}: ${a.path} (${a.bytes} bytes${a.truncated ? ', CLIPPED' : ''})`,
        ),
      );
    }
    box.appendChild(ag);
  }

  const det = el('details', 'prompt-details');
  det.open = true; // the point of this section is seeing the prompt
  det.appendChild(el('summary', null, 'system prompt'));
  det.appendChild(el('pre', 'prompt-text', d.system));
  box.appendChild(det);

  for (const row of rows) {
    const ed = el('details', 'prompt-details');
    const label = `${row.key} · ${row.layer}${row.dirty ? ' · saved, not live' : ''}`;
    ed.appendChild(el('summary', null, label));

    const ta = el('textarea', 'prompt-edit');
    ta.value = row.disk ?? row.live ?? '';
    ta.spellcheck = false;
    ed.appendChild(ta);

    const actions = el('div', 'prompt-actions');
    const save = el('button', 'chip', 'save');
    save.onclick = async () => {
      save.disabled = true;
      try {
        await api('/api/prompts/save', { key: row.key, text: ta.value, layer: 'project' });
        await loadPrompts();
      } catch (e) {
        pushEntry({ type: 'error', message: e.message });
      } finally {
        save.disabled = false;
      }
    };
    actions.appendChild(save);

    if (row.layer !== 'default') {
      const rev = el('button', 'chip plain', 'revert to built-in');
      rev.onclick = async () => {
        try {
          await api('/api/prompts/revert', { key: row.key, layer: row.layer });
          await loadPrompts();
        } catch (e) {
          pushEntry({ type: 'error', message: e.message });
        }
      };
      actions.appendChild(rev);
    }
    ed.appendChild(actions);
    box.appendChild(ed);
  }

  const src = el('div', 'prompt-sources');
  for (const [key, from] of Object.entries(d.sources || {})) {
    src.appendChild(el('div', null, `${key}: ${from}`));
  }
  box.appendChild(src);
}

async function applyPrompts() {
  try {
    const r = await api('/api/prompts/apply', {});
    // Queued rather than done: say so, because the operator decides whether to send the
    // next message based on which prompt is in force.
    if (r.staged) {
      pushEntry({ type: 'notice', message: 'prompt changes queued for the next step boundary' });
    }
    await loadPrompts();
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  }
}

async function loadCtxHistory() {
  try {
    ctx.history = await api('/api/context/history');
    drawCtxGrowth();
  } catch { /* keep the last good curve */ }
}

function drawCtxGrowth() {
  const box = $('chart-ctx-growth');
  if (typeof uPlot === 'undefined') {
    $('ctx-chart-note').textContent = 'uplot is not installed — growth plot unavailable';
    return;
  }
  const pts = ctx.history.points || [];
  const limit = ctx.history.limit || null;
  // The curve alone only says "going up". Drawn against the limit it says how long you
  // have before compaction, which is the question the pane is open to answer — and it
  // is why the server sends `limit` at all.
  $('ctx-chart-note').textContent = limit
    ? `limit ${fmtTokens(limit)}${
        ctx.history.compactAt ? ` · auto-compact at ${Math.round(ctx.history.compactAt * 100)}%` : ''
      }`
    : '';
  if (!pts.length) { box.innerHTML = ''; return; }
  const data = [pts.map((p) => p.t), pts.map((p) => p.tokens), pts.map(() => limit)];
  const w = Math.max(240, $('view-ctx').clientWidth - 40);
  if (ctx.growthChart) {
    if (ctx.growthChart._w !== w) {
      ctx.growthChart._w = w;
      ctx.growthChart.setSize({ width: w, height: 180 });
    }
    ctx.growthChart.setData(data);
    return;
  }
  box.innerHTML = '';
  ctx.growthChart = new uPlot(
    chartOpts({
      title: 'context growth over the session',
      width: w,
      height: 180,
      xLabel: 'time',
      xValue: (_u, v) => (v == null ? '—' : new Date(v).toLocaleTimeString()),
      xAxisFmt: (v) => new Date(v).toLocaleTimeString(),
      series: [
        { label: 'ctx', stroke: '#56b6c2', width: 2 },
        { label: 'limit', stroke: '#e06c75', width: 1, dash: [4, 4] },
      ],
    }),
    data,
    box,
  );
  ctx.growthChart._w = w;
}

async function viewSegment(id) {
  try {
    const d = await api(`/api/context/segment/${id}`);
    $('ctx-seg-title').textContent = `#${d.id} · ${d.type} · ${d.label} · ${fmtTokens(d.tokens)}`;
    $('ctx-seg-body').textContent =
      d.text || (d.image ? '(image content)' : d.video ? '(video content)' : '');
    $('ctx-segment').hidden = false;
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  }
}

// --- models ---
//
// Aimed squarely at OpenRouter, which is the only provider whose list is worth browsing
// rather than knowing: 300+ entries with real pricing, context windows and modality
// flags. A terminal pane can only show fourteen rows at a time and filters by typing;
// a browser can show the lot, sort by price, and filter on capability.

const models = {
  provider: null,     // the provider being browsed, which is not necessarily the live one
  rows: [],
  current: {},
  providers: [],
  efforts: [],
  loaded: false,
};

async function loadModels({ provider, refresh = false } = {}) {
  const p = provider || models.provider || state.session?.provider;
  $('m-status').textContent = refresh ? 'refreshing catalog…' : 'loading…';
  try {
    const q = new URLSearchParams({ provider: p, ...(refresh ? { refresh: '1' } : {}) });
    const d = await api(`/api/models?${q}`);
    models.provider = d.provider;
    models.rows = d.models || [];
    models.current = d.current || {};
    models.providers = d.providers || [];
    models.efforts = d.efforts || [];
    models.loaded = true;
    // A catalog that failed still renders the seed list; the reason sits beside it.
    $('m-status').textContent = d.error
      ? `${d.models.length} from seed — catalog failed: ${d.error}`
      : `${d.models.length} models · ${d.source}`;
  } catch (e) {
    $('m-status').textContent = `could not load models: ${e.message}`;
    models.rows = [];
  }
  renderModels();
}

function renderModels() {
  const provs = $('m-providers');
  provs.innerHTML = '';
  for (const p of models.providers) {
    const b = el('button', 'chip', p.name + (p.hasKey ? '' : ' (no key)'));
    b.disabled = !p.hasKey;
    // Pressed means "being browsed"; the live provider carries a dot as well, so that
    // looking at openrouter while running anthropic is unambiguous.
    b.setAttribute('aria-pressed', String(p.name === models.provider));
    if (p.current) b.appendChild(el('span', 'live-dot', ' ●'));
    b.onclick = () => loadModels({ provider: p.name });
    provs.appendChild(b);
  }

  const eff = $('m-efforts');
  eff.innerHTML = '';
  if (models.current.effort) {
    eff.appendChild(el('span', 'muted', 'effort '));
    for (const e of models.efforts) {
      const b = el('button', 'chip', e.id);
      b.title = e.desc;
      b.setAttribute('aria-pressed', String(e.id === models.current.effort));
      b.onclick = () => switchModel({ effort: e.id });
      eff.appendChild(b);
    }
  }

  const q = $('m-search').value.trim().toLowerCase();
  const wantVision = $('m-vision').checked;
  const wantReason = $('m-reason').checked;
  let rows = models.rows.filter((m) => {
    if (wantVision && !m.vision) return false;
    if (wantReason && !m.effort && !m.thinking) return false;
    if (!q) return true;
    return m.id.toLowerCase().includes(q) || (m.label || '').toLowerCase().includes(q);
  });

  const sort = $('m-sort').value;
  if (sort === 'price') {
    // Unpriced last rather than free: "price n/a" sorting to the top of a cheapest-first
    // list is actively misleading on OpenRouter, where unpriced usually means unknown.
    rows = [...rows].sort((a, b) => (a.inputPrice ?? Infinity) - (b.inputPrice ?? Infinity));
  } else if (sort === 'context') {
    rows = [...rows].sort((a, b) => (b.context || 0) - (a.context || 0));
  } else {
    rows = [...rows].sort((a, b) => a.id.localeCompare(b.id));
  }

  const list = $('m-list');
  list.innerHTML = '';
  for (const m of rows) list.appendChild(modelRow(m));

  // A filter that matches nothing is still a usable way to name a model the catalog has
  // not heard of — a brand-new slug, or a proxy serving something private.
  if (!rows.length && q) {
    const b = el('button', 'm-custom', `use "${$('m-search').value.trim()}" as a custom model id`);
    b.onclick = () => switchModel({ model: $('m-search').value.trim() });
    list.appendChild(b);
  }
}

function modelRow(m) {
  const live = models.provider === models.current.provider && m.id === models.current.model;
  const row = el('div', `m-row${live ? ' live' : ''}`);

  const main = el('div', 'm-main');
  main.appendChild(el('span', 'm-id', m.id));
  if (m.label && m.label !== m.id) main.appendChild(el('span', 'muted', m.label));
  row.appendChild(main);

  const meta = el('div', 'm-meta');
  if (m.remoteOnly) {
    meta.appendChild(el('span', 'muted', 'from provider — no local metadata'));
  } else {
    meta.appendChild(el('span', null, `${fmtTokens(m.context)} ctx`));
    meta.appendChild(
      el('span', m.inputPrice == null ? 'muted' : '',
        m.inputPrice == null ? 'price n/a' : `$${m.inputPrice} / $${m.outputPrice} per Mtok`),
    );
    if (m.vision) meta.appendChild(el('span', 'tag', 'vision'));
    if (m.video) meta.appendChild(el('span', 'tag', 'video'));
    if (m.effort || m.thinking) meta.appendChild(el('span', 'tag', 'reasoning'));
    if (m.maxOutput) meta.appendChild(el('span', 'muted', `${fmtTokens(m.maxOutput)} out`));
  }
  row.appendChild(meta);

  const act = el('div', 'm-act');
  if (live) {
    act.appendChild(el('span', 'live-tag', '● running'));
  } else {
    const b = el('button', 'chip', 'use');
    b.onclick = () => switchModel({ model: m.id });
    act.appendChild(b);
  }
  row.appendChild(act);
  return row;
}

/**
 * Switching is a POST, not a local mutation: the harness owns cfg, and the REPL has to
 * see the change too. The confirmation comes back over the event stream as a transcript
 * notice like any other.
 */
async function switchModel(want) {
  $('m-status').textContent = 'switching…';
  try {
    await api('/api/model', {
      provider: models.provider,
      persist: $('m-persist').checked,
      ...want,
    });
    await refreshSession();
    await loadModels();
  } catch (e) {
    $('m-status').textContent = `could not switch: ${e.message}`;
  }
}

// --- provider keys ---
//
// The only part of this client that handles a secret. The value goes straight into the
// POST body and is never put in the DOM, never logged, and never kept in `keys` state:
// the input is read at submit time and cleared immediately after. What comes back, and
// what the event stream broadcasts, is maskKey's description.

const keys = { providers: [], open: false, editing: null };

async function loadKeys() {
  try {
    const d = await api('/api/keys');
    keys.providers = d.providers || [];
  } catch (e) {
    keys.providers = [];
    $('m-status').textContent = `could not load providers: ${e.message}`;
  }
  renderKeys();
}

function renderKeys() {
  $('keys').hidden = !keys.open;
  const list = $('k-list');
  list.innerHTML = '';

  for (const p of keys.providers) {
    const row = el('div', `k-row${p.current ? ' live' : ''}`);

    const name = el('div', 'k-name');
    name.appendChild(el('span', null, p.name));
    if (p.current) name.appendChild(el('span', 'live-tag', ' ● running'));
    row.appendChild(name);

    const meta = el('div', 'k-meta');
    if (p.hasKey) {
      meta.appendChild(el('span', null, p.masked));
      meta.appendChild(el('span', 'muted', `${p.varName} from ${p.origin}`));
    } else {
      meta.appendChild(el('span', 'warn', 'no key'));
      meta.appendChild(el('span', 'muted', `will be saved as ${p.varName}`));
    }
    row.appendChild(meta);

    const act = el('div', 'k-act');
    if (keys.editing === p.name) {
      const input = el('input', 'k-input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = `paste a ${p.name} key`;
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submitKey(p.name, input);
        if (e.key === 'Escape') { keys.editing = null; renderKeys(); }
      });
      act.appendChild(input);
      const ok = el('button', 'chip', 'set');
      ok.onclick = () => submitKey(p.name, input);
      act.appendChild(ok);
      const no = el('button', 'chip plain', 'cancel');
      no.onclick = () => { keys.editing = null; renderKeys(); };
      act.appendChild(no);
      // Focus after the row is in the DOM, or the caret lands nowhere.
      setTimeout(() => input.focus(), 0);
    } else if (!p.editable) {
      // Set in the server's shell environment, which outranks the .env davai writes.
      // Offering an edit that cannot take effect is worse than not offering one.
      act.appendChild(el('span', 'muted', 'from the environment — unset it to change'));
    } else {
      const b = el('button', 'chip', p.hasKey ? 'replace' : 'add key');
      b.onclick = () => { keys.editing = p.name; renderKeys(); };
      act.appendChild(b);
      if (p.hasKey && !p.current) {
        const x = el('button', 'chip plain', 'clear');
        x.onclick = () => clearKey(p.name);
        act.appendChild(x);
      }
    }
    row.appendChild(act);
    list.appendChild(row);
  }
}

async function submitKey(provider, input) {
  const key = input.value.trim();
  if (!key) return;
  // Cleared before the await: a slow verify must not leave the secret sitting in a
  // focused field on a phone screen.
  input.value = '';
  input.disabled = true;
  $('m-status').textContent = `verifying ${provider} key…`;
  try {
    const d = await api('/api/keys', {
      provider,
      key,
      persist: $('k-persist').checked,
    });
    keys.providers = d.providers || keys.providers;
    keys.editing = null;
    $('m-status').textContent = `${provider} key set${d.persisted ? ' and saved to .env' : ''}`;
    renderKeys();
    await loadModels({ provider });
  } catch (e) {
    $('m-status').textContent = `key not set: ${e.message}`;
    input.disabled = false;
    renderKeys();
  }
}

async function clearKey(provider) {
  try {
    const d = await api('/api/keys', {
      provider,
      clear: true,
      persist: $('k-persist').checked,
    });
    keys.providers = d.providers || keys.providers;
    renderKeys();
  } catch (e) {
    $('m-status').textContent = `could not clear: ${e.message}`;
  }
}

function toggleKeys(open) {
  keys.open = open ?? !keys.open;
  keys.editing = null;
  if (keys.open) loadKeys();
  else renderKeys();
}

// --- .env provider blocks ---
//
// Several endpoint-and-key sets in one .env, one live at a time. The server does the
// editing; this renders the blocks and sends the name of the one to switch to. Values
// arrive with secrets already masked — session/profiles.js masks before the state
// leaves the process, so an unmasked key is never on this connection.

const envb = { file: '', blocks: [], active: [], preamble: [], open: false, expanded: null };

async function loadEnv() {
  try {
    const d = await api('/api/env');
    Object.assign(envb, { file: d.file, blocks: d.blocks || [], active: d.active || [], preamble: d.preamble || [] });
  } catch (e) {
    envb.blocks = [];
    $('m-status').textContent = `could not read .env: ${e.message}`;
  }
  renderEnv();
}

function renderEnv() {
  $('envblocks').hidden = !envb.open;
  $('e-file').textContent = envb.file || '';
  const list = $('e-list');
  list.innerHTML = '';

  if (!envb.blocks.length) {
    list.appendChild(
      el('div', 'muted', 'No #---# blocks in this .env — add one to keep several providers side by side.'),
    );
    return;
  }

  for (const b of envb.blocks) {
    const row = el('div', `k-row${b.enabled ? ' live' : ''}`);

    const name = el('div', 'k-name');
    name.appendChild(el('span', null, b.name));
    if (b.enabled) name.appendChild(el('span', 'live-tag', ' ● live'));
    row.appendChild(name);

    const meta = el('div', 'k-meta');
    const what = [b.provider, b.baseURL].filter(Boolean).join(' → ');
    // The remark on the header line: "#---# mistral sucks" is a note, not part of the name.
    if (b.note) meta.appendChild(el('span', 'muted', b.note));
    meta.appendChild(el('span', null, what || b.vars.map((v) => v.name).join(', ')));
    if (!b.closed) meta.appendChild(el('span', 'muted', 'open-ended (no #-end-provider-#)'));
    // Duplicates are candidates, not clutter: say how many and let "show" offer the pick.
    const opts = b.vars.filter((v) => v.choices.length);
    if (opts.length) {
      meta.appendChild(
        el('span', 'muted', opts.map((v) => `${v.name}: ${v.choices.length} options`).join(' · ')),
      );
    }
    row.appendChild(meta);

    const act = el('div', 'k-act');
    const show = el('button', 'chip plain', envb.expanded === b.name ? 'hide' : 'show');
    show.onclick = () => {
      envb.expanded = envb.expanded === b.name ? null : b.name;
      renderEnv();
    };
    act.appendChild(show);
    if (!b.enabled) {
      const use = el('button', 'chip', 'make live');
      use.onclick = () => switchEnv(b.name);
      act.appendChild(use);
    }
    row.appendChild(act);

    if (envb.expanded === b.name) {
      const box = el('div', 'e-vars');
      for (const v of b.vars) {
        if (!v.choices.length) {
          const line = el('div', v.enabled ? null : 'off');
          line.textContent = `${v.enabled ? ' ' : '#'}${v.name}=${v.value}`;
          box.appendChild(line);
          continue;
        }
        // One-hot: several assignments of the same name, exactly one effective.
        box.appendChild(el('div', 'muted', `${v.name} — ${v.choices.length} options, one live`));
        for (const c of v.choices) {
          const opt = el('div', `e-opt${c.chosen ? ' on' : ''}`);
          const pick = el('button', 'chip plain', c.chosen ? '●' : '○');
          pick.title = c.chosen ? 'in effect' : 'use this value';
          pick.onclick = () => chooseEnvVar(b.name, v.name, c.line);
          opt.appendChild(pick);
          opt.appendChild(el('span', c.chosen ? null : 'off', c.value));
          box.appendChild(opt);
        }
      }
      row.appendChild(box);
    }
    list.appendChild(row);
  }

  if (envb.active.length > 1) {
    list.appendChild(
      el('div', 'warn', `${envb.active.join(' and ')} are both live — the last in the file wins. Pick one.`),
    );
  }
  if (envb.preamble.length) {
    list.appendChild(el('div', 'muted', `always applied: ${envb.preamble.join(', ')}`));
  }
}

async function switchEnv(block) {
  $('m-status').textContent = block ? `switching to ${block}…` : 'disabling all blocks…';
  try {
    const d = await api('/api/env', { block });
    Object.assign(envb, { blocks: d.blocks || [], active: d.active || [], preamble: d.preamble || [] });
    $('m-status').textContent = d.block
      ? `${d.block} is live — ${d.provider} → ${d.model}`
      : `all blocks disabled — ${d.provider} → ${d.model}`;
    renderEnv();
    // The provider may have moved, so the catalog on screen is for the old one.
    await loadModels({ provider: d.provider });
  } catch (e) {
    $('m-status').textContent = `not switched: ${e.message}`;
    // The server rolls the file back on failure; re-read rather than trust local state.
    loadEnv();
  }
}

/**
 * Pick one of several assignments of the same name inside a block, and make that block
 * live. Same request as a switch, with `var` and the line of the chosen assignment.
 */
async function chooseEnvVar(block, name, line) {
  $('m-status').textContent = `${block}: ${name}…`;
  try {
    const d = await api('/api/env', { block, var: name, line });
    Object.assign(envb, { blocks: d.blocks || [], active: d.active || [], preamble: d.preamble || [] });
    $('m-status').textContent = `${d.block} — ${d.name}=${d.value} — ${d.provider} → ${d.model}`;
    renderEnv();
    await loadModels({ provider: d.provider });
  } catch (e) {
    $('m-status').textContent = `not changed: ${e.message}`;
    // The server rolls the file back on failure; re-read rather than trust local state.
    loadEnv();
  }
}

function toggleEnv(open) {
  envb.open = open ?? !envb.open;
  if (envb.open) loadEnv();
  else renderEnv();
}

// --- artifacts ---

const arts = { items: [], open: new Set() };

async function loadArtifacts() {
  try {
    const d = await api('/api/artifacts');
    arts.items = d.items || [];
  } catch { arts.items = []; }
  renderArtifacts();
}

function renderArtifacts() {
  const list = $('art-list');
  list.innerHTML = '';
  $('art-empty').hidden = arts.items.length > 0;
  // Newest first: the one just emitted is the one being looked for.
  for (const a of [...arts.items].reverse()) list.appendChild(artifactRow(a));
}

function artifactRow(a) {
  const d = el('details', 'art');
  d.open = arts.open.has(a.n);
  d.addEventListener('toggle', () => {
    if (d.open) { arts.open.add(a.n); loadArtifactBody(a, d); }
    else arts.open.delete(a.n);
  });

  const s = el('summary');
  s.appendChild(el('span', 'art-n', `#${a.n}`));
  s.appendChild(el('span', 'art-lang', a.lang || 'text'));
  s.appendChild(el('span', 'muted', `${a.lines} lines · ${fmtBytes(a.bytes)}`));
  s.appendChild(el('span', 'art-prev', (a.preview || '').split('\n')[0] || ''));
  d.appendChild(s);

  const body = el('pre', 'art-body', '…');
  d.appendChild(body);

  const act = el('div', 'art-act');
  // Download is the thing a browser can do and a terminal cannot: the REPL's clipboard
  // copy runs on the machine davai is on, which is the wrong machine from a phone.
  const dl = el('a', 'chip', 'download');
  dl.href = `/api/artifact/${a.n}?download=1&token=${encodeURIComponent(state.token)}`;
  dl.setAttribute('download', a.name || `artifact-${a.n}.txt`);
  act.appendChild(dl);

  const copy = el('button', 'chip', 'copy');
  copy.onclick = async () => {
    try {
      const text = body.dataset.loaded ? body.textContent : (await api(`/api/artifact/${a.n}`)).text;
      await navigator.clipboard.writeText(text);
      copy.textContent = 'copied';
      setTimeout(() => { copy.textContent = 'copy'; }, 1200);
    } catch {
      // Clipboard needs a secure context: plain http over a LAN is not one, and the
      // download link is the honest fallback rather than a silent no-op.
      copy.textContent = 'use download';
    }
  };
  act.appendChild(copy);

  const nameIn = el('input', 'art-path');
  nameIn.value = a.name || `artifact-${a.n}.txt`;
  nameIn.spellcheck = false;
  act.appendChild(nameIn);

  const save = el('button', 'chip', 'save to repo');
  save.onclick = async () => {
    save.disabled = true;
    try {
      const r = await api('/api/artifact/save', { n: a.n, path: nameIn.value.trim() });
      save.textContent = `saved → ${r.path}`;
    } catch (e) {
      save.textContent = e.message;
    }
    setTimeout(() => { save.textContent = 'save to repo'; save.disabled = false; }, 2500);
  };
  act.appendChild(save);

  d.appendChild(act);
  if (d.open) loadArtifactBody(a, d);
  return d;
}

async function loadArtifactBody(a, d) {
  const body = d.querySelector('.art-body');
  if (body.dataset.loaded) return;
  try {
    const full = await api(`/api/artifact/${a.n}`);
    body.textContent = full.text;
    body.dataset.loaded = '1';
  } catch (e) {
    body.textContent = `could not load: ${e.message}`;
  }
}

const fmtBytes = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)}kB` : `${n}B`);

// --- tx repl ---

const txRepl = { snap: null, history: [], histIdx: -1, draft: '' };

async function loadTx() {
  try {
    txRepl.snap = await api('/api/tx');
  } catch {
    txRepl.snap = { codeMode: false, queued: [], stateKeys: [], statePreview: {}, entries: [] };
  }
  renderTx();
}

function renderTx() {
  const s = txRepl.snap || { codeMode: false, queued: [], stateKeys: [], statePreview: {}, entries: [] };
  $('tx-mode-note').textContent = s.codeMode
    ? '· LLM + operator enabled (CODE_MODE_PROTOCOL in system prompt)'
    : '· LLM tx prompt is OFF — click "enable LLM tx" or run /tx on so the model can emit tx';
  const tog = $('tx-toggle-llm');
  tog.textContent = s.codeMode ? 'disable LLM tx' : 'enable LLM tx';
  tog.setAttribute('aria-pressed', String(Boolean(s.codeMode)));

  const keys = s.stateKeys || [];
  $('tx-state').textContent = keys.length
    ? `state (${keys.length} key${keys.length === 1 ? '' : 's'}): ` +
      keys.map((k) => `${k} = ${s.statePreview?.[k] ?? ''}`).join(' · ')
    : 'state: (empty — assign properties on `state` to share across turns)';

  const qBox = $('tx-queued');
  const queued = s.queued || [];
  qBox.hidden = queued.length === 0;
  qBox.textContent = queued.length
    ? `▲ ${queued.length} operator tx snippet${queued.length > 1 ? 's' : ''} queued for atomic application at the next turn boundary`
    : '';

  const log = $('tx-log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  log.innerHTML = '';
  const entries = s.entries || [];
  $('tx-empty').hidden = entries.length > 0;

  for (const e of entries) {
    const card = el('div', `tx-card ${e.origin === 'operator' ? 'operator' : 'agent'}${e.ok ? '' : ' fail'}`);
    const head = el('div', 'tx-card-head');
    head.appendChild(el('strong', null, `#${e.seq}`));
    head.appendChild(
      el(
        'span',
        `tx-origin ${e.origin === 'operator' ? 'operator' : 'agent'}`,
        e.origin === 'operator' ? 'operator' : `llm${e.turn ? ` · turn ${e.turn}` : ''}`,
      ),
    );
    if (e.description) head.appendChild(el('span', null, e.description));
    head.appendChild(
      el(
        'span',
        e.ok ? 'op-ok' : 'op-fail',
        e.ok
          ? `${e.changes?.length || 0} changed · ${e.opsCount || 0} fs ops${e.durationMs != null ? ` · ${e.durationMs}ms` : ''}`
          : `failed${e.durationMs != null ? ` (${e.durationMs}ms)` : ''}`,
      ),
    );
    if (e.ts) head.appendChild(el('span', 'muted', new Date(e.ts).toLocaleTimeString()));
    card.appendChild(head);

    if (e.code) card.appendChild(el('pre', null, e.code));
    if (e.ok) {
      if (e.changes?.length) {
        const ch = e.changes
          .map((c) => `${c.path} ${c.action} (${c.delta >= 0 ? '+' : ''}${c.delta} lines)`)
          .join('\n');
        card.appendChild(el('pre', 'tx-logs', ch));
      }
      if (e.logs?.length) card.appendChild(el('pre', 'tx-logs', `logs:\n${e.logs.join('\n')}`));
      if (e.output !== undefined) card.appendChild(el('pre', 'tx-out', `→ ${e.output}`));
    } else if (e.error) {
      card.appendChild(el('pre', 'tx-err', e.error));
    }
    log.appendChild(card);
  }
  if (atBottom) log.scrollTop = log.scrollHeight;
}

async function sendTx() {
  const input = $('tx-input');
  const code = input.value.trim();
  if (!code) return;
  txRepl.history.unshift(code);
  txRepl.histIdx = -1;
  input.value = '';
  try {
    await api('/api/submit', { text: `tx ${code}` });
    await loadTx();
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  }
}

// --- perf: one dataset, three resolutions ---
//
// The chip in the header is a canvas sparkline of per-turn throughput, drawn by hand
// because a 120px strip does not justify a chart library. Hovering it opens the same
// series at readable size in an overlay; clicking it opens the dedicated pane, which is
// the only place with room for the intra-turn bucket plot.

/**
 * How far the accumulator may extrapolate past its last sample. It exists to keep the
 * clock moving between polls, not to invent history: a sample older than this means the
 * poll stalled, and the next refresh corrects it.
 */
const MAX_EXTRAPOLATE_MS = 6000;

const perf = {
  turns: [],
  session: null,
  /** Live estimate, char-derived: the provider's token count only arrives at turn end. */
  liveTps: 0,
  chars: 0,
  timer: null,
  paneTimer: null,
  paneTick: 0,
  lastTypingPost: 0,
};

function recordLocalTyping() {
  const now = Date.now();
  if (perf.session) {
    perf.session.state = 'user-typing';
    perf.session.lastLocalTypingAt = now;
  }
  if (now - perf.lastTypingPost > 1000) {
    perf.lastTypingPost = now;
    api('/api/typing', {}).catch(() => {});
  }
}

async function refreshPerf() {
  try {
    const d = await api('/api/perf');
    perf.turns = d.turns || [];
    perf.session = d.session ? { ...d.session, fetchedAt: Date.now() } : null;
  } catch { /* leave the last good series up */ }
  drawSpark();
  if (!$('perf-pop').hidden) drawPop();
  if (currentTab === 'perf') drawPane();
}

/**
 * The perf tab's heartbeat.
 *
 * Two cadences, deliberately split. The accumulator is redrawn locally every second so
 * the session clock ticks smoothly; the network poll is slower and only as frequent as
 * the data can actually change — a completed turn needs a turn to finish. Polling at the
 * redraw rate was spending a request a second to re-render numbers that had not moved.
 */
function startPaneTick() {
  stopPaneTick();
  perf.paneTick = 0;
  perf.paneTimer = setInterval(() => {
    renderSessionAccumulator();
    perf.paneTick++;
    const every = state.busy ? 2 : 5;
    if (perf.paneTick % every === 0) refreshPerf();
  }, 1000);
}

function stopPaneTick() {
  clearInterval(perf.paneTimer);
  perf.paneTimer = null;
}

function meterChars(n) { perf.chars += n; }

function startLiveMeter() {
  clearInterval(perf.timer);
  perf.chars = 0;
  perf.liveTps = 0;
  perf.timer = setInterval(() => {
    // ~4 chars per token. Approximate on purpose: the exact figure is reconciled against
    // the provider's usage at turn end, and this only has to move the right way.
    perf.liveTps = perf.chars / 4;
    perf.chars = 0;
    drawSpark();
    if (state.busy) {
      renderLiveControlBar();
      if (!state.follow) updateFollowUi();
    }
  }, 1000);
}

function stopLiveMeter() {
  clearInterval(perf.timer);
  perf.timer = null;
  perf.liveTps = 0;
  perf.chars = 0;
  drawSpark();
}

const turnTps = (t) =>
  t.durationMs && t.ttftMs != null && t.durationMs > t.ttftMs
    ? t.tokens / ((t.durationMs - t.ttftMs) / 1000)
    : 0;

function fmtDuration(ms) {
  const sec = Math.max(0, ms || 0) / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  if (m < 60) return `${m}m ${String(s).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

function describeTurnConfig(t) {
  if (!t) return '';
  const provModel = [t.provider, t.model].filter(Boolean).join('/') || 'unknown model';
  const parts = [`turn ${t.turn}`, provModel];
  if (t.effort) parts.push(`effort ${t.effort}`);
  if (t.contextTokens) parts.push(`${fmtTokens(t.contextTokens)} ctx`);
  if (t.contextLimit) parts.push(`limit ${fmtTokens(t.contextLimit)}`);
  if (t.maxTokens) parts.push(`max ${fmtTokens(t.maxTokens)} out`);
  if (t.startedAt) parts.push(new Date(t.startedAt).toLocaleTimeString());
  return parts.join(' · ');
}

function sparkSeries() {
  const hist = perf.turns.map(turnTps);
  return state.busy ? [...hist, perf.liveTps] : hist;
}

function drawSpark() {
  const c = $('spark');
  if (!c) return;
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth || 120;
  const h = c.clientHeight || 18;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);

  const all = sparkSeries();
  const data = all.slice(-40);
  const now = data.length ? data[data.length - 1] : 0;
  $('perf-now').textContent = data.length ? `${now.toFixed(0)} tok/s` : '—';
  $('perf-now').className = state.busy ? 'hot-text' : 'muted';
  if (data.length < 2) return;

  const max = Math.max(...data, 1);
  const step = w / (data.length - 1);
  g.lineWidth = 1.5;
  g.strokeStyle = state.busy ? '#98c379' : '#56b6c2';
  g.beginPath();
  data.forEach((v, i) => {
    const x = i * step;
    const y = h - 1 - (v / max) * (h - 2);
    if (i) g.lineTo(x, y); else g.moveTo(x, y);
  });
  g.stroke();
}

/**
 * Shared uPlot options.
 *
 * Notice `scales: { x: { time: false } }`! uPlot defaults `scales.x.time` to `true`, which
 * interprets x values as Unix epoch seconds and formats turn numbers (1, 2, 3...) or
 * intra-turn elapsed seconds (0, 1, 2...) as 1970-01-01 00:00:01 UTC — i.e.
 * "12/31/69 4:00pm" in US Pacific time.
 */
const AXES = (xFmt) => [
  {
    stroke: '#6b7487',
    grid: { stroke: '#1e2430' },
    ticks: { stroke: '#1e2430' },
    ...(xFmt ? { values: (_u, splits) => splits.map(xFmt) } : {}),
  },
  { stroke: '#6b7487', grid: { stroke: '#1e2430' }, ticks: { stroke: '#1e2430' } },
];

function chartOpts({ title, width, height, xLabel = 'turn', xValue, xAxisFmt, series, onHover }) {
  return {
    title,
    width,
    height,
    scales: { x: { time: false } },
    series: [
      {
        label: xLabel,
        ...(xValue ? { value: xValue } : {}),
      },
      ...series,
    ],
    axes: AXES(xAxisFmt),
    legend: { show: true },
    cursor: { y: false },
    ...(onHover
      ? {
          hooks: {
            setCursor: [
              (u) => {
                // Passed through even when null — that is the cursor leaving the plot,
                // and the readout has to clear rather than keep showing the last point
                // as though it were still selected.
                const idx = u.cursor.idx;
                onHover(idx == null || idx < 0 ? -1 : idx);
              },
            ],
          },
        }
      : {}),
  };
}

function hasPlot() { return typeof uPlot !== 'undefined'; }

function turnXValue(_u, v, _sIdx, idx) {
  if (idx == null || !perf.turns[idx]) return v == null ? '—' : `#${v}`;
  return describeTurnConfig(perf.turns[idx]);
}

function turnAxisFmt(v) {
  return Number.isInteger(v) ? `#${v}` : '';
}

// --- perf: session accumulator ---

function renderSessionAccumulator() {
  const s = perf.session;
  if (!s) return;
  // Capped: this extrapolates one sample forward to keep the clock moving between polls,
  // and a stale sample must not be able to invent minutes. Anything longer than a couple
  // of poll intervals means the data is old, and the next refresh will correct it.
  const extraMs = Math.min(MAX_EXTRAPOLATE_MS, Math.max(0, Date.now() - (s.fetchedAt || Date.now())));
  const totals = { ...(s.totals || { modelMs: 0, opsMs: 0, userTypingMs: 0, userIdleMs: 0 }) };
  let liveState = s.state || (state.busy ? 'model' : 'user-idle');
  if (state.busy) {
    liveState = 'model';
    totals.modelMs += extraMs;
  } else if (s.lastLocalTypingAt && Date.now() - s.lastLocalTypingAt <= 5000) {
    liveState = 'user-typing';
    totals.userTypingMs += extraMs;
  } else if (liveState === 'user-typing' && extraMs <= 5000) {
    totals.userTypingMs += extraMs;
  } else {
    if (!state.busy) liveState = 'user-idle';
    totals.userIdleMs += extraMs;
  }
  const elapsedMs = Math.max(
    1,
    (s.elapsedMs || 0) + extraMs,
    totals.modelMs + totals.opsMs + totals.userTypingMs + totals.userIdleMs,
  );

  const stateTag =
    liveState === 'user-typing'
      ? '*user-typing*'
      : liveState === 'user-idle'
        ? '*user-idle*'
        : liveState;
  $('perf-state').textContent = stateTag;
  $('pop-state').textContent = `· ${stateTag}`;
  $('perf-elapsed').textContent =
    `started ${new Date(s.startedAt).toLocaleTimeString()} · ${fmtDuration(elapsedMs)} total`;

  const bar = $('perf-bar');
  bar.innerHTML = '';
  const cats = [
    { kind: 'model', label: 'model', ms: totals.modelMs },
    { kind: 'ops', label: 'ops', ms: totals.opsMs },
    { kind: 'user-typing', label: '*user-typing*', ms: totals.userTypingMs },
    { kind: 'user-idle', label: '*user-idle*', ms: totals.userIdleMs },
  ];
  for (const c of cats) {
    if (c.ms <= 0) continue;
    const seg = el('div', `perf-seg ${c.kind}`);
    const pct = (c.ms / elapsedMs) * 100;
    seg.style.width = `${pct.toFixed(2)}%`;
    seg.title = `${c.label}: ${fmtDuration(c.ms)} (${pct.toFixed(1)}%)`;
    bar.appendChild(seg);
  }

  const tot = $('perf-totals');
  tot.innerHTML = '';
  for (const c of cats) {
    const pct = ((c.ms / elapsedMs) * 100).toFixed(0);
    const item = el('span');
    item.appendChild(el('i', `perf-swatch ${c.kind}`));
    item.appendChild(document.createTextNode(`${c.label} `));
    item.appendChild(el('b', null, fmtDuration(c.ms)));
    item.appendChild(document.createTextNode(` (${pct}%)`));
    tot.appendChild(item);
  }

  const tl = $('perf-timeline');
  tl.innerHTML = '';
  const phases = s.phases || [];
  for (const p of phases) {
    const dur = Math.max(0, (p.endedAt || s.now) - (p.startedAt || s.startedAt));
    if (dur <= 0) continue;
    const seg = el('div', `perf-seg ${p.kind}`);
    seg.style.width = `${((dur / elapsedMs) * 100).toFixed(2)}%`;
    const who =
      p.kind === 'model'
        ? `turn #${p.turn || '?'} (${[p.provider, p.model].filter(Boolean).join('/')}${p.effort ? `, effort ${p.effort}` : ''})`
        : p.kind === 'ops'
          ? `${p.ops || 1} op(s)`
          : `*${p.kind}*`;
    seg.title = `${who} · ${fmtDuration(dur)} (${new Date(p.startedAt).toLocaleTimeString()})`;
    tl.appendChild(seg);
  }
}

// --- perf: hover overlay ---

let popCharts = [];

function drawPop() {
  for (const c of popCharts) c.destroy();
  popCharts = [];
  if (perf.session) renderSessionAccumulator();
  if (!hasPlot() || !perf.turns.length) return;
  const idx = perf.turns.map((t) => t.turn);
  // The overlay is `left:8px; right:8px` on a phone, and a canvas does not shrink to fit
  // its box the way an image would — a fixed 340 overflowed the panel below ~360px.
  const w = Math.max(220, Math.min(340, document.documentElement.clientWidth - 32));
  popCharts.push(
    new uPlot(
      chartOpts({
        title: 'tok/s per turn',
        width: w,
        height: 110,
        xValue: turnXValue,
        xAxisFmt: turnAxisFmt,
        series: [{ label: 'tok/s', stroke: '#98c379', width: 2 }],
      }),
      [idx, perf.turns.map(turnTps)],
      $('pop-tps'),
    ),
  );
  popCharts.push(
    new uPlot(
      chartOpts({
        title: 'ttft (s)',
        width: w,
        height: 110,
        xValue: turnXValue,
        xAxisFmt: turnAxisFmt,
        series: [{ label: 'ttft', stroke: '#e5c07b', width: 2 }],
      }),
      [idx, perf.turns.map((t) => (t.ttftMs ?? 0) / 1000)],
      $('pop-ttft'),
    ),
  );
}

function openPop() {
  if (currentTab === 'perf') return; // the full pane is already showing this
  $('think-pop').hidden = true;
  $('perf-pop').hidden = false;
  // Draw from what we have so the overlay appears on the same frame as the hover, then
  // refresh. Without the refetch the accumulator extrapolates from whenever perf was
  // last fetched — which outside the perf tab is the last `done` event, so hovering
  // after ten idle minutes charged all ten to whichever bucket was live.
  drawPop();
  refreshPerf();
}

function closePop() {
  $('perf-pop').hidden = true;
  for (const c of popCharts) c.destroy();
  popCharts = [];
}

// --- perf: full pane ---

/**
 * Live uPlot instances, keyed by slot.
 *
 * Reconciled rather than rebuilt. Destroying and re-constructing four canvases on every
 * poll is what made this pane feel heavy, and it also threw away the cursor, the legend
 * readout and any in-progress hover on each refresh — so the tooltip you were reading
 * vanished under you every two seconds. An instance is torn down only when its identity
 * changes (a different turn in the detail plot); a size change goes through setSize and
 * new numbers go through setData.
 *
 * @type {Map<string, {u: object, w: number, h: number, cols: number}>}
 */
const paneCharts = new Map();

function paneWidth() {
  return Math.max(240, $('view-perf').clientWidth - 40);
}

/**
 * Create, resize or refill one chart. `key` is its identity: change it and the old
 * instance is discarded, keep it and the existing canvas is reused.
 */
function upsertChart(key, target, opts, data) {
  const prev = paneCharts.get(key);
  if (prev && prev.cols === data.length) {
    if (prev.w !== opts.width || prev.h !== opts.height) {
      prev.w = opts.width;
      prev.h = opts.height;
      prev.u.setSize({ width: opts.width, height: opts.height });
    }
    prev.u.setData(data);
    return;
  }
  if (prev) prev.u.destroy();
  target.innerHTML = '';
  paneCharts.set(key, {
    u: new uPlot(opts, data, target),
    w: opts.width,
    h: opts.height,
    cols: data.length,
  });
}

/** Drop every chart whose key is not in `keep` — e.g. the detail plot for an old turn. */
function reapCharts(keep) {
  for (const [key, c] of paneCharts) {
    if (keep.has(key)) continue;
    c.u.destroy();
    paneCharts.delete(key);
  }
}

function destroyPaneCharts() {
  for (const c of paneCharts.values()) c.u.destroy();
  paneCharts.clear();
}

/**
 * Width-only reflow. setSize re-lays-out an existing canvas, which is far cheaper than a
 * rebuild and is what makes dragging a window edge smooth rather than stuttery.
 */
function resizePaneCharts() {
  if (currentTab !== 'perf' || !paneCharts.size) return;
  const w = paneWidth();
  for (const c of paneCharts.values()) {
    // Guarded: setSize can itself change the scrollbar and therefore the width, and
    // without this the observer and the resize feed each other.
    if (c.w === w) continue;
    c.w = w;
    c.u.setSize({ width: w, height: c.h });
  }
}

function showPointMeta(idx) {
  const t = perf.turns[idx];
  if (!t) {
    // The cursor left the plot area. Leaving the last hovered turn up reads as the
    // current selection, which it is not.
    $('perf-point-meta').textContent = '';
    return;
  }
  $('perf-point-meta').textContent =
    `${describeTurnConfig(t)} · ${turnTps(t).toFixed(1)} tok/s · ttft ${((t.ttftMs ?? 0) / 1000).toFixed(2)}s · ${t.tokens || 0} out tok`;
}

function drawPane() {
  renderSessionAccumulator();

  // The <select> is rebuilt only when the turn list actually changed. Replacing its
  // options on every poll closed the dropdown in the operator's face if they happened to
  // have it open, and reset the keyboard selection.
  const sel = $('perf-turn');
  const want = perf.turns.map((t) => String(t.turn)).join(',');
  if (sel.dataset.turns !== want) {
    const prev = sel.value;
    sel.innerHTML = '';
    for (const t of perf.turns) {
      const label = [
        `turn ${t.turn}`,
        [t.provider, t.model].filter(Boolean).join('/'),
        t.effort ? `effort ${t.effort}` : null,
      ].filter(Boolean).join(' · ');
      const o = el('option', null, label);
      o.value = String(t.turn);
      sel.appendChild(o);
    }
    sel.dataset.turns = want;
    if (prev && perf.turns.some((t) => String(t.turn) === prev)) sel.value = prev;
    else if (perf.turns.length) sel.value = String(perf.turns[perf.turns.length - 1].turn);
  }

  const selectedTurn = perf.turns.find((x) => String(x.turn) === sel.value) || perf.turns.at(-1);
  $('perf-turn-meta').textContent = selectedTurn ? describeTurnConfig(selectedTurn) : '';

  if (!hasPlot()) {
    $('perf-note').textContent = 'uplot is not installed — plots unavailable';
    return;
  }
  $('perf-note').textContent = perf.turns.length ? '' : 'no completed turns yet';
  if (!perf.turns.length) {
    destroyPaneCharts();
    return;
  }

  const w = paneWidth();
  const idx = perf.turns.map((t) => t.turn);
  const points = { show: perf.turns.length < 40 };

  upsertChart('tps', $('chart-tps'), chartOpts({
    title: 'tokens/sec (streaming) — hover point for model/provider/settings',
    width: w,
    height: 190,
    xValue: turnXValue,
    xAxisFmt: turnAxisFmt,
    onHover: showPointMeta,
    series: [{ label: 'tok/s', stroke: '#98c379', width: 2, points }],
  }), [idx, perf.turns.map(turnTps)]);

  upsertChart('ttft', $('chart-ttft'), chartOpts({
    title: 'time to first token (s)',
    width: w,
    height: 190,
    xValue: turnXValue,
    xAxisFmt: turnAxisFmt,
    onHover: showPointMeta,
    series: [{ label: 'ttft', stroke: '#e5c07b', width: 2, points }],
  }), [idx, perf.turns.map((t) => (t.ttftMs ?? 0) / 1000)]);

  upsertChart('ctx', $('chart-ctx'), chartOpts({
    title: 'context tokens',
    width: w,
    height: 190,
    xValue: turnXValue,
    xAxisFmt: turnAxisFmt,
    onHover: showPointMeta,
    series: [{ label: 'ctx', stroke: '#56b6c2', width: 2, points }],
  }), [idx, perf.turns.map((t) => t.contextTokens || 0)]);

  drawTurnDetail(w);
}

/**
 * Second-by-second throughput inside one turn — the view that shows a stall during a
 * large da_ops payload as a hole rather than averaging it away. Bucket tokens are the
 * harness's pre-reconciliation estimate, which is why the title says so.
 */
function drawTurnDetail(w) {
  const t = perf.turns.find((x) => String(x.turn) === $('perf-turn').value);
  const b = t?.buckets || [];
  const keep = new Set(['tps', 'ttft', 'ctx']);
  if (b.length < 2) {
    reapCharts(keep);
    $('chart-turn').innerHTML = '';
    return;
  }
  // Buckets are the harness's pre-reconciliation estimate; `scale` is what the provider's
  // reported usage rescaled the turn by. Both are needed for this curve's area to match
  // the token count shown beside it and the terminal's own plot of the same turn.
  const step = (b[1].t - b[0].t) || 1000;
  const per = (1000 / step) * (t.scale || 1);
  const x = b.map((p) => (p.t - b[0].t) / 1000);
  // Keyed by turn: the title carries the turn's settings and uPlot fixes a title at
  // construction, so a different turn has to be a different instance.
  const key = `turn-${t.turn}`;
  keep.add(key);
  reapCharts(keep);
  upsertChart(key, $('chart-turn'), chartOpts({
    title: `${describeTurnConfig(t)} · estimated tok/s by second`,
    width: w,
    height: 190,
    xLabel: 'elapsed (s)',
    xValue: (_u, v) => (v == null ? '—' : `${Number(v).toFixed(1)}s`),
    xAxisFmt: (v) => `${v}s`,
    series: [
      { label: 'total', stroke: '#98c379', width: 2 },
      { label: 'thinking', stroke: '#c678dd', width: 1 },
      { label: 'text', stroke: '#56b6c2', width: 1 },
    ],
  }), [x, b.map((p) => p.tok * per), b.map((p) => (p.think || 0) * per), b.map((p) => (p.text || 0) * per)]);
}

// --- approvals ---

/**
 * One overlay, but the agent can have more than one request outstanding and a reconnect
 * replays every open one. Queue the rest rather than overwriting: a request that is shown
 * and then clobbered is never answered, and the agent waits on it forever.
 */
const approvalQueue = [];

function showApproval(req) {
  if (!req?.id) return;
  if (state.pendingApproval?.id === req.id) return;
  if (approvalQueue.some((r) => r.id === req.id)) return;
  if (state.pendingApproval) {
    approvalQueue.push(req);
    return;
  }
  renderApproval(req);
}

function renderApproval(req) {
  state.pendingApproval = req;
  const rawCmd = req.op?.cmd || '';
  $('approval-cmd').textContent = rawCmd || '(unknown command)';
  $('approval-cmd').hidden = false;
  const edit = $('approval-edit');
  edit.hidden = true;
  edit.value = rawCmd;
  $('approve-edit').hidden = Boolean(req.operator);
  const secret = $('approval-secret');
  secret.hidden = !req.sudo;
  secret.value = '';
  $('approval').hidden = false;
  (req.sudo ? secret : $('approve-yes')).focus();
}

function startApprovalEdit() {
  if (!state.pendingApproval) return;
  const edit = $('approval-edit');
  if (!edit.hidden) return;
  $('approval-cmd').hidden = true;
  edit.hidden = false;
  $('approve-edit').hidden = true;
  edit.focus();
  edit.setSelectionRange(edit.value.length, edit.value.length);
}

/**
 * @param {string} [id] resolve this specific request; omitted means whatever is on screen.
 *   `approval-resolved` can name one still in the queue, and promoting a dead request to
 *   the screen is the other way the buttons end up doing nothing.
 */
function hideApproval(id) {
  if (id) {
    const i = approvalQueue.findIndex((r) => r.id === id);
    if (i !== -1) approvalQueue.splice(i, 1);
    if (state.pendingApproval && state.pendingApproval.id !== id) return;
  }
  state.pendingApproval = null;
  const next = approvalQueue.shift();
  if (next) return renderApproval(next);
  $('approval').hidden = true;
  $('input').focus();
}

async function answer(allow) {
  const req = state.pendingApproval;
  if (!req) return;
  const edit = $('approval-edit');
  const secret = $('approval-secret');
  const editedCmd = !edit.hidden ? edit.value.trim() : '';
  if (allow && !edit.hidden && !editedCmd) return;
  const body = { id: req.id, allow };
  if (allow && !edit.hidden && editedCmd !== (req.op?.cmd || '')) body.cmd = editedCmd;
  if (allow && req.sudo && secret.value) body.secret = secret.value;
  secret.value = '';
  hideApproval();
  // A stale answer (the REPL got there first) comes back {stale:true} and is not an error.
  await api('/api/approve', body).catch(() => {});
}

// --- composer ---

async function send({ preempt = false } = {}) {
  const input = $('input');
  const text = input.value.trim();
  if (!text) {
    if (preempt && state.busy) {
      await triggerActNow();
    }
    return;
  }
  state.history.unshift(text);
  state.histIdx = -1;
  input.value = '';
  resize(input);
  hideComplete();
  syncComposerState();
  if (!state.follow && !state.followLockedOff) setFollow(true);
  // The echo comes back over the event stream like every other entry: the harness is
  // the single writer, so nothing here is applied optimistically.
  try {
    await api('/api/submit', preempt ? { text, preempt: true } : { text });
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  }
}

async function triggerActNow() {
  if (!state.busy) return;
  if (!state.follow && !state.followLockedOff) setFollow(true);
  try {
    await api('/api/act', {});
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  }
}

async function triggerNudge({ preempt = false } = {}) {
  const input = $('input');
  const note = input.value.trim();
  if (note) {
    state.history.unshift(note);
    state.histIdx = -1;
    input.value = '';
    resize(input);
    hideComplete();
    syncComposerState();
  }
  if (!state.follow && !state.followLockedOff) setFollow(true);
  try {
    await api('/api/nudge', { ...(note ? { note } : {}), ...(preempt ? { preempt: true } : {}) });
  } catch (e) {
    pushEntry({ type: 'error', message: e.message });
  }
}

function resize(ta) {
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(ta.scrollHeight, window.innerHeight * 0.4)}px`;
}

// --- completion ---

let completeItems = [];
let completeSel = 0;

function updateComplete() {
  const v = $('input').value;
  if (!v.startsWith('/') || v.includes(' ') || v.includes('\n')) return hideComplete();
  const q = v.slice(1).toLowerCase();
  completeItems = state.commands.filter((c) => c.name.startsWith('/') && c.name.slice(1).startsWith(q));
  if (!completeItems.length) return hideComplete();
  completeSel = 0;
  renderComplete();
}

function renderComplete() {
  const box = $('complete');
  box.innerHTML = '';
  completeItems.forEach((c, i) => {
    const row = el('div', i === completeSel ? 'sel' : '');
    row.appendChild(el('b', null, c.name));
    row.appendChild(document.createTextNode(`  ${c.desc}`));
    row.onclick = () => acceptComplete(i);
    box.appendChild(row);
  });
  box.hidden = false;
}

function acceptComplete(i = completeSel) {
  const c = completeItems[i];
  if (!c) return;
  $('input').value = `${c.name} `;
  hideComplete();
  $('input').focus();
}

function hideComplete() {
  completeItems = [];
  $('complete').hidden = true;
}

// --- tabs ---

const TABS = ['chat', 'tx', 'perf', 'ctx', 'models', 'art'];

let currentTab = 'chat';
function setTab(name) {
  currentTab = name;
  for (const t of TABS) {
    $(`view-${t}`).hidden = t !== name;
    $(`tab-${t}`).classList.toggle('active', t === name);
  }
  stopPaneTick();
  if (name === 'perf') {
    closePop();
    // Draw immediately from the data already in hand so the tab paints on the click,
    // then refresh in the background. Awaiting the fetch first showed an empty pane for
    // a round trip, which on a phone over cellular is very visible.
    drawPane();
    refreshPerf();
    // The accumulator ticks every second so the session clock moves; the network poll
    // inside is slower. See startPaneTick.
    startPaneTick();
  } else {
    // Charts of a hidden pane cannot be measured and will not be seen. Dropping them
    // keeps four canvases and their listeners out of memory while the tab is away.
    destroyPaneCharts();
  }
  if (name === 'tx') {
    loadTx();
    $('tx-input').focus();
  }
  if (name === 'ctx') {
    refreshSession();
    loadCtxHistory();
    loadPrompts();
  }
  // The catalog is cached in-process on the server, so reopening is cheap; the first
  // open is the only one that waits on the network.
  if (name === 'models' && !models.loaded) loadModels();
  if (name === 'art') loadArtifacts();
  if (name === 'chat' && state.follow) scrollChatToBottom();
  updateFollowUi();
}

// --- wiring ---

function bind() {
  const input = $('input');

  input.addEventListener('input', () => {
    recordLocalTyping();
    resize(input);
    updateComplete();
    syncComposerState();
  });

  input.addEventListener('paste', async (e) => {
    const raw = e.clipboardData?.getData('text/plain') || '';
    if (!raw || !/[\r\n]/.test(raw) || raw.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n').length <= 1) {
      return;
    }
    e.preventDefault();
    recordLocalTyping();
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    try {
      const r = await api('/api/paste', { text: raw });
      const insert = r?.captured?.placeholder ?? raw.replace(/\r\n?/g, '\n');
      input.value = input.value.slice(0, start) + insert + input.value.slice(end);
      const nextPos = start + insert.length;
      input.setSelectionRange(nextPos, nextPos);
    } catch {
      const fallback = raw.replace(/\r\n?/g, '\n');
      input.value = input.value.slice(0, start) + fallback + input.value.slice(end);
      const nextPos = start + fallback.length;
      input.setSelectionRange(nextPos, nextPos);
    }
    resize(input);
    updateComplete();
  });

  input.addEventListener('keydown', (e) => {
    recordLocalTyping();
    if (completeItems.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        completeSel = (completeSel + 1) % completeItems.length;
        return renderComplete();
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        completeSel = (completeSel - 1 + completeItems.length) % completeItems.length;
        return renderComplete();
      }
      if (e.key === 'Tab' || (e.key === 'Enter' && completeItems.length === 1)) {
        e.preventDefault();
        return acceptComplete();
      }
      if (e.key === 'Escape') return hideComplete();
    }

    // Ctrl/Cmd+Enter interrupts the stream immediately with the typed steer (or triggers Act Now if empty).
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      return send({ preempt: true });
    }
    // Enter sends, shift+enter is a newline — the REPL's binding, not a browser's.
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      return send();
    }
    // History recall, only from an untouched or already-recalled line.
    if (e.key === 'ArrowUp' && (input.selectionStart === 0 || state.histIdx >= 0)) {
      if (state.histIdx === -1) state.draft = input.value;
      if (state.histIdx + 1 < state.history.length) {
        e.preventDefault();
        state.histIdx++;
        input.value = state.history[state.histIdx];
        resize(input);
      }
      return;
    }
    if (e.key === 'ArrowDown' && state.histIdx >= 0) {
      e.preventDefault();
      state.histIdx--;
      input.value = state.histIdx === -1 ? state.draft : state.history[state.histIdx];
      resize(input);
    }
  });

  $('send').onclick = () => send();
  $('interrupt-steer').onclick = () => send({ preempt: true });
  $('nudge-btn').onclick = () => triggerNudge();
  $('nudge-now').onclick = () => triggerNudge({ preempt: true });
  $('cancel').onclick = () => api('/api/cancel', {}).catch(() => {});
  $('interrupt-now').onclick = () => api('/api/cancel', {}).catch(() => {});
  $('act-now').onclick = () => triggerActNow();
  $('think-expand').onclick = () => {
    state.thinkExpanded = !state.thinkExpanded;
    $('thinking').classList.toggle('expanded', state.thinkExpanded);
    renderLiveControlBar();
    if (state.follow) scrollChatToBottom();
  };
  $('follow-btn').onclick = () => toggleFollow();
  $('follow-pill').onclick = () => setFollow(true);
  $('tp-close').onclick = () => toggleThinkPop(false);
  $('tp-vis').onclick = () => {
    if (!state.session || state.session.provider === 'gemini') return;
    updateBudget({ thinkingVisible: state.session.thinkingVisible === false });
  };

  scroller().addEventListener('scroll', () => {
    if (Date.now() - programmaticScrollAt < 80) return;
    const box = scroller();
    const dist = box.scrollHeight - box.scrollTop - box.clientHeight;
    if (dist > 48) {
      if (state.follow) {
        state.follow = false;
        updateFollowUi();
      } else {
        updateFollowUi();
      }
    } else if (dist <= 20) {
      if (!state.follow && !state.followLockedOff) setFollow(true);
      else updateFollowUi();
    }
  });
  $('thinking').addEventListener('scroll', () => {
    const th = $('thinking');
    const dist = th.scrollHeight - th.scrollTop - th.clientHeight;
    thinkingScrollPaused = dist > 32;
  });

  function stepBudgetRemote(target, dir) {
    api('/api/budget', { step: { target, dir } })
      .then((r) => {
        if (state.session) {
          state.session.thinkBudget = r.thinkBudget;
          state.session.maxTokens = r.maxTokens;
          renderHeader(state.session);
          renderLiveControlBar();
        }
      })
      .catch(() => {});
  }

  $('budget-chip').addEventListener('wheel', (e) => {
    if (!e.shiftKey && !e.altKey && !e.ctrlKey) return;
    e.preventDefault();
    const target = e.ctrlKey || (e.altKey && e.shiftKey) ? 'out' : 'think';
    const dir = e.deltaY < 0 ? 'up' : 'down';
    stepBudgetRemote(target, dir);
  }, { passive: false });
  $('budget-chip').onclick = () => toggleThinkPop();
  $('approve-yes').onclick = () => answer(true);
  $('approve-edit').onclick = startApprovalEdit;
  $('approve-no').onclick = () => answer(false);
  $('approval-edit').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); answer(true); }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      $('approval-edit').hidden = true;
      $('approval-cmd').hidden = false;
      $('approve-edit').hidden = false;
      $('approve-yes').focus();
    }
  });
  $('approval-secret').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); answer(true); }
  });

  $('tab-name-btn').onclick = openTabNameEditor;
  $('tab-name-save').onclick = () => saveTabNameEditor();
  $('tab-name-cancel').onclick = closeTabNameEditor;
  $('tab-name-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveTabNameEditor(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeTabNameEditor(); }
  });

  for (const t of TABS) $(`tab-${t}`).onclick = () => setTab(t);
  $('codemode-badge').onclick = () => setTab('tx');
  $('tx-run').onclick = sendTx;
  $('tx-refresh').onclick = loadTx;
  $('tx-toggle-llm').onclick = async () => {
    const want = !(txRepl.snap?.codeMode);
    try {
      await api('/api/submit', { text: want ? '/tx on' : '/tx off' });
      await refreshSession();
      await loadPrompts();
      await loadTx();
    } catch (e) {
      pushEntry({ type: 'error', message: e.message });
    }
  };
  $('tx-clear-state').onclick = async () => {
    try {
      await api('/api/submit', { text: '/tx --clear-state' });
      await loadTx();
    } catch (e) {
      pushEntry({ type: 'error', message: e.message });
    }
  };
  $('tx-input').addEventListener('keydown', (e) => {
    recordLocalTyping();
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendTx();
      return;
    }
    const ta = $('tx-input');
    if (e.key === 'ArrowUp' && (ta.selectionStart === 0 || txRepl.histIdx >= 0)) {
      if (txRepl.histIdx === -1) txRepl.draft = ta.value;
      if (txRepl.histIdx + 1 < txRepl.history.length) {
        e.preventDefault();
        txRepl.histIdx++;
        ta.value = txRepl.history[txRepl.histIdx];
      }
      return;
    }
    if (e.key === 'ArrowDown' && txRepl.histIdx >= 0) {
      e.preventDefault();
      txRepl.histIdx--;
      ta.value = txRepl.histIdx === -1 ? txRepl.draft : txRepl.history[txRepl.histIdx];
    }
  });

  for (const id of ['m-search', 'm-vision', 'm-reason', 'm-sort']) {
    $(id).addEventListener('input', renderModels);
  }
  $('m-search').addEventListener('keydown', (e) => {
    // Enter on a filter that matched exactly one model picks it, like the REPL pane.
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const rows = $('m-list').querySelectorAll('.m-row');
    if (rows.length === 1) rows[0].querySelector('button')?.click();
  });
  $('m-refresh').onclick = () => loadModels({ refresh: true });
  $('m-keys').onclick = () => toggleKeys();
  $('k-close').onclick = () => toggleKeys(false);
  $('m-env').onclick = () => toggleEnv();
  $('e-close').onclick = () => toggleEnv(false);
  $('e-off').onclick = () => switchEnv(null);

  for (const k of FILTERS) $(`f-${k}`).onclick = () => toggleFilter(k);
  $('fold-all').onclick = () => setFoldAll(false);
  $('unfold-all').onclick = () => setFoldAll(true);

  // Hover explodes the chip into an overlay; click goes to the full-resolution pane.
  // Touch has no hover, so the click path has to be the complete one.
  const chip = $('perf-chip');
  chip.addEventListener('mouseenter', openPop);
  chip.addEventListener('focus', openPop);
  chip.addEventListener('blur', closePop);
  chip.addEventListener('click', () => { closePop(); setTab('perf'); });
  const pop = $('perf-pop');
  const maybeClose = (e) => {
    if (!chip.contains(e.relatedTarget) && !pop.contains(e.relatedTarget)) closePop();
  };
  chip.addEventListener('mouseleave', maybeClose);
  pop.addEventListener('mouseleave', maybeClose);

  $('perf-turn').onchange = () => drawPane();

  // Context tab: row actions, selection, summarization and compaction.
  $('ctx-select-all').onchange = () => selectAllCtx($('ctx-select-all').checked);
  $('ctx-summarize').onclick = summarizeSelected;
  $('ctx-compact').onclick = compactNow;
  $('ctx-seg-close').onclick = () => { $('ctx-segment').hidden = true; };

  document.addEventListener('mousedown', (e) => {
    const tPop = $('think-pop');
    if (!tPop.hidden && !tPop.contains(e.target) && !$('budget-chip').contains(e.target)) {
      toggleThinkPop(false);
    }
  });

  // Global keys, matching the REPL where a browser allows it.
  document.addEventListener('keydown', (e) => {
    if (state.pendingApproval) {
      if (e.key === 'Escape') { e.preventDefault(); answer(false); }
      return;
    }
    if (e.key === 'Escape') {
      if (completeItems.length) return hideComplete();
      if (!$('think-pop').hidden) return toggleThinkPop(false);
      if (!$('perf-pop').hidden) return closePop();
      if (state.busy) api('/api/cancel', {}).catch(() => {});
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      toggleFollow();
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      triggerNudge();
      return;
    }
    if (((e.ctrlKey && e.key === 'o') || (e.altKey && e.key.toLowerCase() === 'a')) && state.busy) {
      e.preventDefault();
      triggerActNow();
      return;
    }
    if (e.altKey && !e.metaKey && (e.key === '=' || e.key === '+')) {
      e.preventDefault();
      stepBudgetRemote(e.ctrlKey ? 'out' : 'think', 'up');
      return;
    }
    if (e.altKey && !e.metaKey && (e.key === '-' || e.key === '_')) {
      e.preventDefault();
      stepBudgetRemote(e.ctrlKey ? 'out' : 'think', 'down');
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === '.' || e.key === '>')) {
      e.preventDefault();
      stepBudgetRemote('out', 'up');
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === ',' || e.key === '<')) {
      e.preventDefault();
      stepBudgetRemote('out', 'down');
      return;
    }
    if (e.ctrlKey && e.key === 'g') { e.preventDefault(); setTab(currentTab === 'ctx' ? 'chat' : 'ctx'); }
    if (e.ctrlKey && e.key === 't') { e.preventDefault(); setTab(currentTab === 'perf' ? 'chat' : 'perf'); }
  });

  // Resize is a reflow, not a rebuild: setSize keeps the data and the cursor. Coalesced
  // onto an animation frame because a window drag fires this continuously, and four
  // chart rebuilds per event is what made dragging the edge stutter.
  let resizeFrame = null;
  const onResize = () => {
    if (resizeFrame) return;
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = null;
      drawSpark();
      resizePaneCharts();
      if (!$('perf-pop').hidden) drawPop();
      if (currentTab === 'ctx') drawCtxGrowth();
    });
  };
  window.addEventListener('resize', onResize);
  // Catches the cases a window resize does not: the on-screen keyboard opening, a phone
  // rotating, or the scrollbar appearing as the transcript grows.
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(onResize).observe($('view-perf'));
  }
}

// --- boot ---

async function start(token) {
  state.token = token;
  const d = await api('/api/session'); // the token's first real test
  state.session = d;
  sessionStorage.setItem('davai-token', token);
  $('gate').hidden = true;
  $('app').hidden = false;
  renderHeader(d);
  renderContext(d.context);
  // Load the prompt panel at startup so the context tab is populated before its
  // first click; setTab('ctx') refetches it too.
  loadPrompts();
  loadFilters();
  applyFilters();
  try {
    state.commands = (await api('/api/commands')).commands || [];
  } catch { state.commands = []; }
  bind();
  connect();
  refreshPerf();
  $('input').focus();
}

$('gate-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await start($('gate-token').value.trim());
  } catch (err) {
    $('gate-error').textContent = err.message;
  }
});

// A token in the URL (the link the banner prints) or from this tab's last connection.
const urlToken = new URL(location.href).searchParams.get('token');
const saved = sessionStorage.getItem('davai-token');
if (urlToken || saved) {
  start(urlToken || saved)
    .then(() => history.replaceState(null, '', '/'))
    .catch(() => { $('gate').hidden = false; });
} else {
  $('gate').hidden = false;
}