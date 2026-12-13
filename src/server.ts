import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { bus, type LogEntry, type ServerMessage } from './bus.ts';
import { ROOT, loadConfig, loadDotEnv } from './config.ts';
import { SessionManager } from './sessions.ts';
import { Orchestrator } from './orchestrator.ts';
import { effectiveTts, streamTts } from './tts.ts';
import { fleetSnapshot, type VoiceLabeler } from './fleet.ts';
import { projectBoard } from './projects.ts';
import { openTerminal } from './mac.ts';
import { execFile } from 'node:child_process';

loadDotEnv();
const cfg = loadConfig();
const sessions = new SessionManager(cfg);
const orchestrator = new Orchestrator(cfg, sessions);

/** Label sessions Voice Command itself started, so the dashboard can tell them from terminal sessions. */
const voiceLabel: VoiceLabeler = (sessionId) => {
  if (sessionId === orchestrator.sessionId) return { source: 'Voice orchestrator' };
  const s = sessions.list().find((x) => x.sdkSessionId === sessionId);
  return s ? { source: s.kind === 'research' ? 'Voice research' : 'Voice worker', label: s.label } : undefined;
};
orchestrator.fleet = () => fleetSnapshot(voiceLabel);

// The dashboard subscribes to a fleet snapshot every 2s; nothing is scanned while no one is watching.
const fleetWatchers = new Set<WebSocket>();
setInterval(async () => {
  for (const w of fleetWatchers) if (w.readyState !== WebSocket.OPEN) fleetWatchers.delete(w);
  if (!fleetWatchers.size) return;
  const data = JSON.stringify({ type: 'fleet', sessions: await fleetSnapshot(voiceLabel), at: Date.now() });
  for (const w of fleetWatchers) w.send(data);
}, 2000);

// The project board refreshes every 10s while someone has it open (git and the vault change slowly).
const boardWatchers = new Set<WebSocket>();
const sendBoard = async (targets: Iterable<WebSocket>) => {
  const data = JSON.stringify({ type: 'board', board: await projectBoard(cfg, await fleetSnapshot(voiceLabel)), at: Date.now() });
  for (const w of targets) if (w.readyState === WebSocket.OPEN) w.send(data);
};
setInterval(() => {
  for (const w of boardWatchers) if (w.readyState !== WebSocket.OPEN) boardWatchers.delete(w);
  if (boardWatchers.size) void sendBoard(boardWatchers);
}, 10_000);

/** Buttons on a project card. Only configured projects; the vault note opens in Obsidian. */
async function projectAction(m: { action?: string; project?: string; task?: string }) {
  const p = cfg.projects.find((x) => x.name === m.project);
  if (!p) return;
  if (m.action === 'start' && m.task?.trim()) sessions.start(p, m.task.trim());
  else if (m.action === 'terminal') await openTerminal(p.path, 'claude').catch((e) => bus.log('error', `Terminal: ${e.message}`));
  else if (m.action === 'vault' && p.vault && cfg.vaultPath) {
    execFile('open', [`obsidian://open?path=${encodeURIComponent(resolve(cfg.vaultPath, p.vault))}`]);
  }
}

const PUBLIC = resolve(ROOT, 'public');
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

const history: LogEntry[] = [];
bus.on('message', (m: ServerMessage) => {
  if (m.type === 'log') {
    history.push(m.entry);
    if (history.length > 300) history.shift();
    const tag = m.entry.sessionId ? `[${m.entry.sessionId}] ` : '';
    console.log(`${new Date(m.entry.ts).toLocaleTimeString()} ${m.entry.kind.padEnd(9)} ${tag}${m.entry.text.split('\n')[0].slice(0, 200)}`);
  }
  const data = JSON.stringify(m);
  // Speech goes to one client only, so the menu-bar app and a browser tab don't both talk.
  const targets = m.type === 'say' && currentSpeaker() ? [currentSpeaker()!] : wss.clients;
  for (const c of targets) if (c.readyState === WebSocket.OPEN) c.send(data);
});

/** Clients that asked to do the talking, most recent last. The newest one still connected speaks. */
const speakers: WebSocket[] = [];
const currentSpeaker = () => {
  while (speakers.length && speakers.at(-1)!.readyState !== WebSocket.OPEN) speakers.pop();
  return speakers.at(-1);
};
const releaseSpeaker = (ws: WebSocket) => {
  const i = speakers.indexOf(ws);
  if (i !== -1) speakers.splice(i, 1);
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return void res.writeHead(403).end();
  if (url.pathname === '/tts') {
    const text = url.searchParams.get('text') ?? '';
    if (!text || text.length > 2000) return void res.writeHead(400).end('bad text');
    return void streamTts(cfg, text, res).catch((e) => res.headersSent ? res.end() : res.writeHead(500).end(String(e)));
  }
  const path = url.pathname === '/' ? '/index.html' : url.pathname === '/dashboard' ? '/dashboard.html' : url.pathname;
  const file = resolve(PUBLIC, '.' + path);
  if (!file.startsWith(PUBLIC + sep)) return void res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  // Local-only tool: refuse pages from other origins driving it via the user's browser.
  const origin = req.headers.origin ?? '';
  if (origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return ws.close(1008, 'origin');

  const send = (m: ServerMessage) => ws.send(JSON.stringify(m));
  send({ type: 'config', voice: { ...cfg.voice, tts: effectiveTts(cfg) }, projects: cfg.projects.map((p) => p.name) });
  for (const entry of history) send({ type: 'log', entry });
  sessions.broadcast();

  ws.on('message', async (raw) => {
    let m: { type: string; text?: string; id?: string; approve?: boolean; action?: string; project?: string; task?: string };
    try {
      m = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (m.type === 'utterance' && m.text?.trim()) orchestrator.handleUtterance(m.text.trim());
    else if (m.type === 'confirm' && m.id) sessions.resolveConfirmation(m.id, !!m.approve);
    else if (m.type === 'interrupt' && m.id) await sessions.interrupt(m.id);
    else if (m.type === 'stop' && m.id) sessions.stop(m.id);
    else if (m.type === 'send' && m.id && m.text) sessions.send(m.id, m.text);
    else if (m.type === 'board_subscribe') {
      boardWatchers.add(ws);
      await sendBoard([ws]);
    } else if (m.type === 'project_action') {
      await projectAction(m as { action?: string; project?: string; task?: string });
      await sendBoard(boardWatchers);
    } else if (m.type === 'fleet_subscribe') {
      fleetWatchers.add(ws);
      ws.send(JSON.stringify({ type: 'fleet', sessions: await fleetSnapshot(voiceLabel), at: Date.now() }));
    } else if (m.type === 'claim_speaker') { releaseSpeaker(ws); speakers.push(ws); }
    else if (m.type === 'release_speaker') releaseSpeaker(ws);
  });
  ws.on('close', () => {
    releaseSpeaker(ws);
    fleetWatchers.delete(ws);
    boardWatchers.delete(ws);
  });
});

server.listen(cfg.port, '127.0.0.1', () => {
  console.log(`Voice Command on http://localhost:${cfg.port}  (orchestrator ${cfg.orchestratorModel}, TTS ${effectiveTts(cfg)})`);
});

const shutdown = () => {
  sessions.shutdown();
  orchestrator.shutdown();
  process.exit(0);
};
process.on('SIGINT', shutdown);
// Started by the menu-bar app: its stdin pipe closes when the app goes away, however it goes.
if (process.env.VC_EXIT_WITH_PARENT === '1') {
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  process.stdin.resume();
}
process.on('SIGTERM', shutdown);
