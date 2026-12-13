// Voice Command client: speech in (Web Speech API), speech out (browser voice or server-proxied cloud TTS),
// and a live view of sessions, confirmations and the log.

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

let ws;
let voiceCfg = { tts: 'browser', browserVoice: 'Daniel' };
let sessions = [];
let filter = null;
const logEntries = [];

// ---------- connection ----------

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => {
    $('conn').textContent = 'connected';
    $('conn').className = 'conn live';
    if (stt.on) send({ type: 'claim_speaker' });
  };
  ws.onclose = () => {
    $('conn').textContent = 'disconnected, retrying…';
    $('conn').className = 'conn';
    setTimeout(connect, 1500);
  };
  ws.onmessage = (ev) => handle(JSON.parse(ev.data));
}

const send = (msg) => {
  if (ws?.readyState !== 1) return;
  ws.send(JSON.stringify(msg));
  if (msg.type === 'utterance') earcon();
};

// A soft two-note tone so you know a command was heard while the orchestrator thinks.
let audioCtx;
function earcon() {
  try {
    audioCtx ??= new AudioContext();
    const t = audioCtx.currentTime;
    for (const [i, f] of [660, 880].entries()) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t + i * 0.09);
      g.gain.linearRampToValueAtTime(0.06, t + i * 0.09 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.09 + 0.16);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + i * 0.09);
      o.stop(t + i * 0.09 + 0.18);
    }
  } catch {}
}

function handle(m) {
  switch (m.type) {
    case 'config': voiceCfg = m.voice; break;
    case 'log': addLog(m.entry); break;
    case 'say': speech.enqueue(m.text, m.kind); break;
    case 'sessions': sessions = m.sessions; renderSessions(); break;
    case 'confirmations': renderConfirmations(m.items); break;
    case 'orchestrator': document.body.classList.toggle('thinking', m.state === 'thinking'); updateState(); break;
  }
}

// ---------- speech out ----------

const speech = {
  queue: [],
  current: null, // { text, stop() }
  enqueue(text, kind) {
    const item = { text, kind };
    // Replies to the user jump ahead of background announcements.
    if (kind === 'reply') {
      const firstAnnounce = this.queue.findIndex((q) => q.kind === 'announce');
      firstAnnounce === -1 ? this.queue.push(item) : this.queue.splice(firstAnnounce, 0, item);
    } else this.queue.push(item);
    this.pump();
  },
  pump() {
    if (this.current || !this.queue.length) return;
    // Never talk over the user: wait until they've been quiet for a moment and nothing is pending.
    if (Date.now() - stt.lastHeard < 1200 || stt.pending) return void setTimeout(() => this.pump(), 300);
    const item = this.queue.shift();
    this.play(item);
  },
  play(item) {
    const done = () => {
      if (this.current?.item !== item) return;
      this.current = null;
      document.body.classList.remove('speaking');
      updateState();
      setTimeout(() => this.pump(), 150);
    };
    document.body.classList.add('speaking');
    if (voiceCfg.tts === 'browser') {
      const u = new SpeechSynthesisUtterance(item.text);
      const voices = speechSynthesis.getVoices();
      u.voice = voices.find((v) => v.name.startsWith(voiceCfg.browserVoice)) || voices.find((v) => v.lang === 'en-GB') || null;
      u.rate = 1.08;
      u.onend = u.onerror = done;
      this.current = { item, stop: () => speechSynthesis.cancel() };
      speechSynthesis.speak(u);
    } else {
      const audio = new Audio(`/tts?text=${encodeURIComponent(item.text)}`);
      audio.onended = audio.onerror = done;
      this.current = { item, stop: () => { audio.pause(); done(); } };
      audio.play().catch(done);
    }
    updateState();
  },
  /** Barge-in: the user started talking, so stop the current sentence. Queued announcements wait. */
  stop() {
    if (!this.current) return;
    const c = this.current;
    c.stop();
    if (this.current === c) { this.current = null; document.body.classList.remove('speaking'); }
    updateState();
  },
};
speechSynthesis.onvoiceschanged = () => speechSynthesis.getVoices();

// ---------- speech in ----------

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
const words = (s) => s.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);

const stt = {
  on: false,
  lastHeard: 0,
  pending: '', // finalised text waiting for a pause before it is sent
  flushTimer: null,
  rec: null,
  start() {
    if (!Recognition) {
      $('state').textContent = 'Speech recognition needs Chrome. You can still type.';
      return;
    }
    this.on = true;
    document.body.classList.add('listening');
    this.rec = new Recognition();
    this.rec.lang = 'en-GB';
    this.rec.continuous = true;
    this.rec.interimResults = true;
    this.rec.onresult = (ev) => this.onresult(ev);
    this.rec.onerror = (ev) => {
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
        this.stop();
        $('state').textContent = 'Microphone blocked. Allow it in the address bar.';
      }
    };
    // Chrome ends recognition after silence; keep it alive while we're on.
    this.rec.onend = () => { if (this.on) try { this.rec.start(); } catch {} };
    this.rec.start();
    send({ type: 'claim_speaker' });
    updateState();
  },
  stop() {
    this.on = false;
    send({ type: 'release_speaker' });
    document.body.classList.remove('listening', 'hearing');
    try { this.rec?.stop(); } catch {}
    $('interim').textContent = '';
    updateState();
  },
  /** Is this transcript just our own voice coming back through the mic? */
  isEcho(text) {
    if (!speech.current) return false;
    const spoken = new Set(words(speech.current.item.text));
    const heard = words(text);
    if (!heard.length) return true;
    if (heard.length === 1 && /^(stop|wait|quiet|shush|enough)$/.test(heard[0])) return false;
    const novel = heard.filter((w) => !spoken.has(w)).length;
    return heard.length < 2 || novel / heard.length < 0.5;
  },
  onresult(ev) {
    let interim = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      const text = r[0].transcript.trim();
      if (!text) continue;
      if (this.isEcho(text)) continue;
      this.lastHeard = Date.now();
      speech.stop();
      if (r.isFinal) this.pending = (this.pending + ' ' + text).trim();
      else interim += text + ' ';
    }
    document.body.classList.toggle('hearing', !!interim);
    $('interim').textContent = (this.pending + ' ' + interim).trim();
    clearTimeout(this.flushTimer);
    if (this.pending) this.flushTimer = setTimeout(() => this.flush(), interim ? 1500 : 800);
  },
  flush() {
    const text = this.pending.trim();
    this.pending = '';
    $('interim').textContent = '';
    document.body.classList.remove('hearing');
    if (text) send({ type: 'utterance', text });
  },
};

function updateState() {
  const b = document.body.classList;
  $('state').textContent =
    b.contains('speaking') ? 'Speaking' :
    b.contains('thinking') ? 'Thinking…' :
    stt.on ? 'Listening' : 'Muted. Click to listen';
}

$('orb').onclick = () => (stt.on ? stt.stop() : stt.start());
$('typeForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('typeInput').value.trim();
  if (text) send({ type: 'utterance', text });
  $('typeInput').value = '';
};
document.addEventListener('keydown', (e) => {
  if (e.target === $('typeInput')) return;
  if (e.key === 'm' || e.key === 'M') stt.on ? stt.stop() : stt.start();
  if (e.key === 'Escape') { speech.queue.length = 0; speech.stop(); }
});

// ---------- rendering ----------

function renderSessions() {
  const list = $('sessionList');
  list.replaceChildren();
  $('sessionCount').textContent = sessions.length ? String(sessions.filter((s) => s.status !== 'stopped').length) : '';
  if (!sessions.length) {
    list.append(el('p', 'empty', 'No sessions yet. Try “start a session on Orchard to run the tests”.'));
    return;
  }
  for (const s of [...sessions].reverse()) {
    const card = el('div', 'card' + (filter === s.id ? ' selected' : ''));
    const top = el('div', 'top');
    const name = el('div', 'name', s.label);
    name.append(el('span', 'id', s.id));
    top.append(name, el('span', `pill ${s.status}`, s.status.replace('_', ' ')));
    card.append(top, el('div', 'task', s.task));
    if (s.lastSpoken) card.append(el('div', 'spoken', s.lastSpoken));
    const meta = el('div', 'meta');
    meta.append(el('span', '', `${s.kind === 'research' ? 'research' : s.cwd.replace(/^\/Users\/[^/]+/, '~')} · $${s.costUsd.toFixed(2)}`));
    const actions = el('div', 'actions');
    if (s.status === 'working' || s.status === 'awaiting_confirmation') actions.append(button('Interrupt', '', () => send({ type: 'interrupt', id: s.id })));
    if (s.status !== 'stopped') actions.append(button('End', 'block', () => send({ type: 'stop', id: s.id })));
    meta.append(actions);
    card.append(meta);
    card.onclick = () => { filter = filter === s.id ? null : s.id; renderSessions(); renderLog(); };
    list.append(card);
  }
}

function button(label, cls, onclick) {
  const b = el('button', `btn ${cls}`, label);
  b.onclick = (e) => { e.stopPropagation(); onclick(); };
  return b;
}

function renderConfirmations(items) {
  const box = $('confirmations');
  box.replaceChildren();
  for (const c of items) {
    const card = el('div', 'confirm');
    card.append(el('div', 'what', `${c.label}: ${c.reason}`), el('code', '', c.detail));
    const actions = el('div', 'actions');
    actions.append(
      button('Allow', 'allow', () => send({ type: 'confirm', id: c.id, approve: true })),
      button('Block', 'block', () => send({ type: 'confirm', id: c.id, approve: false })),
    );
    card.append(actions);
    box.append(card);
  }
}

function entryNode(e) {
  const n = el('div', `entry ${e.kind}`);
  n.append(el('span', 't', new Date(e.ts).toLocaleTimeString()));
  if (e.sessionId) n.append(el('span', 'sid', e.sessionId));
  n.append(document.createTextNode(e.text));
  if (e.text.length > 280) {
    n.classList.add('collapsed');
    n.onclick = () => n.classList.toggle('collapsed');
  }
  return n;
}

function addLog(e) {
  logEntries.push(e);
  if (logEntries.length > 500) logEntries.shift();
  if (filter && e.sessionId !== filter) return;
  const list = $('logList');
  const atBottom = list.parentElement.scrollHeight - list.parentElement.scrollTop - list.parentElement.clientHeight < 40;
  list.append(entryNode(e));
  if (atBottom) list.parentElement.scrollTop = list.parentElement.scrollHeight;
}

function renderLog() {
  const list = $('logList');
  list.replaceChildren(...logEntries.filter((e) => !filter || e.sessionId === filter).map(entryNode));
  $('clearFilter').classList.toggle('hidden', !filter);
  list.parentElement.scrollTop = list.parentElement.scrollHeight;
}
$('clearFilter').onclick = () => { filter = null; renderSessions(); renderLog(); };

connect();
updateState();
