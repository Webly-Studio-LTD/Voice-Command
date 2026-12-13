// Claude Fleet: a project board (projects.js) and every Claude Code session on this Mac with its agents.

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

let fleet = [];
let filter = localStorage.getItem('fleetFilter') || 'all';
let folder = null; // set from a project card: show only sessions in that project's folder
let tab = location.hash === '#sessions' ? 'sessions' : 'projects';
let socket;
const open = { timeline: new Set(), agents: new Set() }; // expanded sections, kept across refreshes

function ago(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
const tildePath = (p) => p.replace(/^\/Users\/[^/]+/, '~');
const isVoice = (s) => s.source.startsWith('Voice');

function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  socket = ws;
  ws.onopen = () => {
    $('conn').textContent = 'live';
    $('conn').className = 'conn live';
    ws.send(JSON.stringify({ type: 'fleet_subscribe' }));
    ws.send(JSON.stringify({ type: 'board_subscribe' }));
  };
  ws.onclose = () => {
    $('conn').textContent = 'disconnected, retrying…';
    $('conn').className = 'conn';
    setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.type === 'fleet') {
      fleet = m.sessions;
      if (tab === 'sessions') render();
    } else if (m.type === 'board') {
      window.renderBoard?.(m.board);
    }
  };
}

/** Shared with projects.js. */
window.dash = {
  send: (msg) => socket?.readyState === 1 && socket.send(JSON.stringify(msg)),
  showSessionsIn(path) {
    folder = path;
    setTab('sessions');
  },
  get tab() { return tab; },
};

function setTab(t) {
  tab = t;
  history.replaceState(null, '', `#${t}`);
  for (const b of $('tabs').children) b.classList.toggle('on', b.dataset.tab === t);
  $('board').hidden = t !== 'projects';
  $('fleet').hidden = t !== 'sessions';
  $('filters').hidden = t !== 'sessions';
  if (t === 'sessions') render();
  else window.renderBoard?.();
}
$('tabs').onclick = (e) => e.target.dataset?.tab && setTab(e.target.dataset.tab);

function render() {
  const shown = fleet.filter((s) => !folder || s.cwd === folder || s.cwd.startsWith(folder + '/')).filter((s) =>
    filter === 'busy' ? s.status === 'busy' :
    filter === 'terminal' ? s.source === 'Terminal' :
    filter === 'voice' ? isVoice(s) : true);

  const running = fleet.reduce((n, s) => n + s.agents.filter((a) => a.running).length, 0);
  const summary = $('summary');
  summary.replaceChildren(
    chip('', `${fleet.length}`, ' sessions'),
    chip('busy', `${fleet.filter((s) => s.status === 'busy').length}`, ' busy'),
    chip('agents-running', `${running}`, ' agents running'),
  );
  if (folder) {
    const f = el('button', 'chip folder', `in ${tildePath(folder)} ✕`);
    f.onclick = () => { folder = null; render(); };
    summary.append(f);
  }

  for (const b of $('filters').children) b.classList.toggle('on', b.dataset.f === filter);

  const root = $('fleet');
  if (!shown.length) {
    root.replaceChildren(el('div', 'empty', fleet.length ? 'Nothing matches this filter.' : 'No Claude Code sessions are running.'));
    return;
  }
  root.replaceChildren(...shown.map(card));
}

function chip(cls, num, label) {
  const c = el('span', `chip ${cls}`);
  c.append(el('b', '', num), document.createTextNode(label));
  return c;
}

function card(s) {
  const c = el('div', `sess ${s.status}`);

  const head = el('div', 'head');
  head.append(el('span', `dot ${s.status}`), el('span', 'title', s.voiceLabel ?? s.name));
  head.append(el('span', `tag ${isVoice(s) ? 'voice' : s.source}`, s.source));
  if (s.status !== 'busy' && s.status !== 'idle') head.append(el('span', 'tag', s.status));
  head.append(el('span', 'when', `${s.status === 'busy' ? 'active' : 'last active'} ${ago(s.updatedAt)}`));
  c.append(head, el('div', 'path', `${tildePath(s.cwd)} · pid ${s.pid} · up ${ago(s.startedAt).replace(' ago', '')}`));

  if (s.lastPrompt) c.append(row('Asked', s.lastPrompt, 'clamp2'));
  const last = s.recent.at(-1);
  if (last) c.append(row('Tool', `${last.text}  ·  ${ago(Date.parse(last.ts))}`, 'mono clamp2'));
  if (s.lastText) c.append(row('Said', s.lastText, 'clamp3'));

  if (s.recent.length > 1) {
    const key = s.sessionId;
    const t = el('button', 'toggle', open.timeline.has(key) ? 'Hide recent tools' : `Recent tools (${s.recent.length})`);
    t.onclick = () => { open.timeline.has(key) ? open.timeline.delete(key) : open.timeline.add(key); render(); };
    c.append(t);
    if (open.timeline.has(key)) {
      const tl = el('div', 'timeline mono');
      for (const e of [...s.recent].reverse()) {
        const line = el('div');
        line.append(el('span', 't', new Date(e.ts).toLocaleTimeString()), document.createTextNode(e.text));
        tl.append(line);
      }
      c.append(tl);
    }
  }

  if (s.agentsTotal) c.append(agentsBlock(s));
  return c;
}

function row(k, v, cls) {
  const r = el('div', 'row');
  r.append(el('div', 'k', k), el('div', `v ${cls}`, v));
  return r;
}

function agentsBlock(s) {
  const box = el('div', 'agents');
  const running = s.agents.filter((a) => a.running);
  const head = el('div', 'ah');
  head.append(el('span', '', `Agents · ${running.length} running · ${s.agentsTotal} total`));
  box.append(head);

  // Running agents always show; finished ones collapse after the three most recent.
  const showAll = open.agents.has(s.sessionId);
  const finished = s.agents.filter((a) => !a.running);
  const visible = [...running, ...(showAll ? finished : finished.slice(0, 3))];
  for (const a of visible) box.append(agentRow(a));

  const hidden = s.agentsTotal - visible.length;
  if (hidden > 0 || showAll) {
    const t = el('button', 'toggle', showAll ? 'Show fewer' : `Show ${hidden} more`);
    t.onclick = () => { showAll ? open.agents.delete(s.sessionId) : open.agents.add(s.sessionId); render(); };
    box.append(t);
  }
  return box;
}

function agentRow(a) {
  const r = el('div', `agent ${a.running ? 'running' : ''}`);
  const desc = el('div', 'desc');
  desc.append(el('span', 'type', a.type + (a.model ? ` · ${a.model}` : '')), document.createTextNode(a.description || '(no description)'));
  r.append(el('span', `dot ${a.running ? 'run' : 'done'}`), desc, el('span', 'ago', a.running ? 'running' : ago(a.updatedAt)));
  // Running: what it's doing now. Finished: what it reported.
  const now = a.running ? a.recent.at(-1)?.text ?? a.lastText : a.lastText ?? a.recent.at(-1)?.text;
  if (now) r.append(el('div', 'now mono', now));
  return r;
}

$('filters').onclick = (e) => {
  const f = e.target.dataset?.f;
  if (!f) return;
  filter = f;
  try { localStorage.setItem('fleetFilter', f); } catch {}
  render();
};

// Keep the "x ago" labels ticking between snapshots.
setInterval(() => tab === 'sessions' && fleet.length && render(), 5000);
connect();
setTab(tab);
