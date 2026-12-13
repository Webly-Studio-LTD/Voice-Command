// Project board: one card per project in Red / Orange / Green / No signal lanes (from the vault's
// Traffic Light note), with Now items, current standing, git state, Claude sessions and actions.
// Uses $, el, ago and tildePath from dashboard.js.

let board = null;
const expanded = new Set(); // projects whose full standing is open
const starting = new Set(); // projects with the "start session" box open

const LANES = [
  ['red', 'Red', 'stuck or overdue'],
  ['orange', 'Orange', 'moving, not resolved'],
  ['green', 'Green', 'fine or waiting on nothing'],
  ['none', 'No signal', 'not on the Traffic Light'],
];

function daysSince(dateStr) {
  const t = Date.parse(dateStr);
  return Number.isNaN(t) ? null : Math.floor((Date.now() - t) / 86400000);
}

window.renderBoard = (next) => {
  if (next) board = next;
  if (window.dash.tab !== 'projects') return;
  const root = $('board');
  const summary = $('summary');
  if (!board) {
    root.replaceChildren(el('div', 'empty', 'Loading projects…'));
    return;
  }

  const p = board.projects;
  const dirty = p.filter((x) => x.git && (x.git.changed || x.git.ahead)).length;
  summary.replaceChildren(
    chip('red', `${p.filter((x) => x.light === 'red').length}`, ' red'),
    chip('', `${p.filter((x) => x.sessions.busy).length}`, ' with busy sessions'),
    chip('', `${dirty}`, ' with unsaved git work'),
  );

  const top = el('section', 'strip');
  if (!board.vaultFound) top.append(el('div', 'muted', 'Vault not found, so status, standing and Traffic Light are missing. Set vaultPath in config.json.'));
  if (board.thisWeek.length) {
    const wk = el('div', 'week');
    wk.append(el('h3', '', 'This week'));
    const ol = el('ol');
    for (const it of board.thisWeek) ol.append(el('li', it.done ? 'done' : '', it.text));
    wk.append(ol);
    top.append(wk);
  }
  if (board.unassigned.length) {
    const un = el('div', 'week');
    un.append(el('h3', '', 'Company-wide'));
    const ul = el('ul');
    for (const it of board.unassigned) {
      const li = el('li');
      li.append(el('span', `ldot ${it.light}`), document.createTextNode(it.text));
      ul.append(li);
    }
    un.append(ul);
    top.append(un);
  }

  const lanes = el('div', 'lanes');
  for (const [key, title, hint] of LANES) {
    const cards = p.filter((x) => (x.light ?? 'none') === key);
    if (!cards.length && key !== 'none') continue;
    const lane = el('section', `lane ${key}`);
    const h = el('h2', '');
    h.append(el('span', `ldot ${key}`), document.createTextNode(`${title} `), el('span', 'count', String(cards.length)), el('span', 'hint', hint));
    lane.append(h, ...cards.map(projectCard));
    lanes.append(lane);
  }
  root.replaceChildren(top, lanes);
};

function projectCard(x) {
  const c = el('article', `pcard ${x.light ?? ''}`);

  const head = el('div', 'phead');
  head.append(el('span', 'pname', x.name));
  if (x.vault?.status) head.append(el('span', `tag st-${x.vault.status}`, x.vault.status));
  const age = x.vault?.updated ? daysSince(x.vault.updated) : null;
  if (age != null) head.append(el('span', `updated ${age > 21 ? 'stale' : ''}`, age === 0 ? 'note updated today' : `note ${age}d old`));
  c.append(head);

  if (x.vault?.standing) {
    const paras = x.vault.standing.split(/\n\s*\n/).filter(Boolean);
    const open = expanded.has(x.name);
    const st = el('div', `standing ${open ? '' : 'clamp4'}`, open ? x.vault.standing : paras.at(-1));
    st.title = open ? 'Click to collapse' : 'Latest paragraph of Current standing. Click for all of it.';
    st.onclick = () => { open ? expanded.delete(x.name) : expanded.add(x.name); window.renderBoard(); };
    c.append(st);
  }

  for (const it of x.traffic) {
    const r = el('div', 'item');
    r.append(el('span', `ldot ${it.light}`), el('span', 'clamp2', it.text));
    r.title = it.text;
    c.append(r);
  }
  // Only open Now items on cards; finished ones stay visible in the This week strip.
  for (const it of x.now.filter((i) => !i.done)) {
    const r = el('div', 'item now');
    r.append(el('span', 'sect', it.section.replace(/^Waiting.*/i, 'Waiting')), el('span', 'clamp2', it.text));
    r.title = it.text;
    c.append(r);
  }

  const meta = el('div', 'pmeta');
  if (x.git) {
    const g = el('div', 'git mono');
    const bits = [`⎇ ${x.git.branch}`];
    if (x.git.changed) bits.push(`${x.git.changed} changed`);
    if (x.git.ahead) bits.push(`↑${x.git.ahead} unpushed`);
    if (x.git.behind) bits.push(`↓${x.git.behind} behind`);
    if (!x.git.upstream) bits.push('no upstream');
    g.textContent = bits.join(' · ');
    if (x.git.changed || x.git.ahead) g.classList.add('dirty');
    meta.append(g);
    if (x.git.lastCommitAt) meta.append(el('div', 'last muted', `last commit ${ago(x.git.lastCommitAt)}: ${x.git.lastCommit}`));
  } else {
    meta.append(el('div', 'git mono muted', 'not a git repo'));
  }
  const s = x.sessions;
  if (s.total) {
    const link = el('button', 'toggle', `${s.total} Claude session${s.total > 1 ? 's' : ''}${s.busy ? ` (${s.busy} busy)` : ''}${s.agentsRunning ? ` · ${s.agentsRunning} agent${s.agentsRunning > 1 ? 's' : ''} running` : ''} →`);
    link.onclick = () => window.dash.showSessionsIn(x.path);
    meta.append(link);
  }
  c.append(meta);

  const actions = el('div', 'pactions');
  const btn = (label, cls, fn) => {
    const b = el('button', `btn ${cls}`, label);
    b.onclick = fn;
    return b;
  };
  actions.append(btn('Start session', 'go', () => { starting.has(x.name) ? starting.delete(x.name) : starting.add(x.name); window.renderBoard(); }));
  actions.append(btn('Terminal', '', () => window.dash.send({ type: 'project_action', action: 'terminal', project: x.name })));
  if (x.vault) actions.append(btn('Vault note', '', () => window.dash.send({ type: 'project_action', action: 'vault', project: x.name })));
  c.append(actions);

  if (starting.has(x.name)) {
    const f = el('form', 'startform');
    const input = el('input');
    input.placeholder = `What should Claude do in ${x.name}?`;
    f.append(input, el('button', 'btn go', 'Go'));
    f.onsubmit = (e) => {
      e.preventDefault();
      if (!input.value.trim()) return;
      window.dash.send({ type: 'project_action', action: 'start', project: x.name, task: input.value.trim() });
      starting.delete(x.name);
      window.renderBoard();
    };
    c.append(f);
    setTimeout(() => input.focus(), 0);
  }
  return c;
}

window.renderBoard();
