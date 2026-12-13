import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { describeCall } from './safety.ts';

/**
 * A read-only view of every Claude Code session running on this Mac and the subagents inside each,
 * built from what Claude Code writes to disk:
 *   ~/.claude/sessions/<pid>.json                          live process registry (busy/idle, cwd, name)
 *   ~/.claude/projects/<cwd>/<sessionId>.jsonl             the session transcript
 *   ~/.claude/projects/<cwd>/<sessionId>/subagents/agent-<id>.{jsonl,meta.json}
 */

const CLAUDE = join(homedir(), '.claude');
const TAIL_BYTES = 256 * 1024;
/** An agent that hasn't finished but hasn't written anything for this long is treated as stalled, not running. */
const AGENT_STALE_MS = 10 * 60_000;
const MAX_AGENTS = 25;

export interface ToolEvent {
  ts: string;
  text: string;
}

export interface FleetAgent {
  id: string;
  type: string;
  description: string;
  model?: string;
  running: boolean;
  updatedAt: number;
  lastText?: string;
  recent: ToolEvent[];
}

export interface FleetSession {
  pid: number;
  sessionId: string;
  name: string;
  cwd: string;
  folder: string;
  source: string;
  voiceLabel?: string;
  status: string;
  startedAt: number;
  updatedAt: number;
  lastPrompt?: string;
  lastText?: string;
  recent: ToolEvent[];
  agents: FleetAgent[];
  agentsTotal: number;
}

/** How a session id relates to Voice Command, so the dashboard can label it. */
export type VoiceLabeler = (sessionId: string) => { source: string; label?: string } | undefined;

interface Parsed {
  /** The last assistant turn ended the conversation (end_turn) or handed back to the parent. */
  finished?: boolean;
  lastPrompt?: string;
  lastText?: string;
  recent: ToolEvent[];
}

const cache = new Map<string, { mtimeMs: number; size: number; parsed: Parsed }>();

async function tailLines(file: string): Promise<string[]> {
  const fh = await open(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift(); // first line is probably cut in half
    return lines.filter(Boolean);
  } finally {
    await fh.close();
  }
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

/** User text that's really harness plumbing (slash-command echoes, reminders, hook output). */
const isPlumbing = (t: string) => /^\s*<(command-|local-command|system-reminder|task-notification|bash-|user-prompt)/.test(t) || t.startsWith('Caveat:');

/** Parse the tail of a transcript for the last prompt, last reply and recent tool calls. Cached by mtime. */
async function parseTranscript(file: string): Promise<Parsed> {
  const st = await stat(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.parsed;
  const parsed = summariseTranscript(await tailLines(file));
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  return parsed;
}

/** Last prompt, last reply, recent tool calls and whether it finished, from transcript JSONL lines. */
export function summariseTranscript(lines: string[]): Parsed {
  const parsed: Parsed = { recent: [] };
  for (const line of lines) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const content = e.message?.content;
    if (e.type === 'user' && !e.isMeta && !e.isSidechain) {
      const text = typeof content === 'string' ? content
        : Array.isArray(content) && !content.some((b: any) => b.type === 'tool_result')
          ? content.filter((b: any) => b.type === 'text').map((b: any) => b.text).join(' ') : '';
      if (text.trim() && !isPlumbing(text)) parsed.lastPrompt = clip(text.trim(), 400);
    } else if (e.type === 'assistant' && Array.isArray(content)) {
      parsed.finished = e.message?.stop_reason === 'end_turn' || content.some((b: any) => b.type === 'tool_use' && b.name === 'SubagentHandback');
      for (const b of content) {
        if (b.type === 'text' && b.text?.trim()) parsed.lastText = clip(b.text.trim(), 600);
        else if (b.type === 'tool_use') parsed.recent.push({ ts: e.timestamp, text: describeCall(b.name, b.input) });
      }
    }
  }
  parsed.recent = parsed.recent.slice(-15);
  return parsed;
}

const transcriptPaths = new Map<string, string>();

/** Transcripts live under the session's encoded cwd; find it by session id rather than re-deriving the encoding. */
async function findTranscript(sessionId: string): Promise<string | undefined> {
  const known = transcriptPaths.get(sessionId);
  if (known) return known;
  for (const dir of await readdir(join(CLAUDE, 'projects')).catch(() => [])) {
    const p = join(CLAUDE, 'projects', dir, `${sessionId}.jsonl`);
    if (await stat(p).then(() => true, () => false)) {
      transcriptPaths.set(sessionId, p);
      return p;
    }
  }
  return undefined;
}

async function readAgents(transcript: string): Promise<{ agents: FleetAgent[]; total: number }> {
  const dir = join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) => /^agent-.+\.jsonl$/.test(f));
  const withTimes = await Promise.all(files.map(async (f) => ({ f, mtimeMs: (await stat(join(dir, f))).mtimeMs })));
  withTimes.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const agents = await Promise.all(withTimes.slice(0, MAX_AGENTS).map(async ({ f, mtimeMs }) => {
    const id = f.replace(/^agent-|\.jsonl$/g, '');
    const meta = JSON.parse(await readFile(join(dir, `agent-${id}.meta.json`), 'utf8').catch(() => '{}'));
    const parsed = await parseTranscript(join(dir, f)).catch(() => ({ recent: [] }) as Parsed);
    return {
      id,
      type: meta.agentType ?? 'agent',
      description: meta.description ?? '',
      model: meta.model,
      running: !parsed.finished && Date.now() - mtimeMs < AGENT_STALE_MS,
      updatedAt: mtimeMs,
      lastText: parsed.lastText,
      recent: parsed.recent.slice(-5),
    } satisfies FleetAgent;
  }));
  return { agents, total: files.length };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const ENTRYPOINTS: Record<string, string> = { cli: 'Terminal', 'sdk-cli': 'Agent SDK', 'sdk-ts': 'Agent SDK', 'sdk-py': 'Agent SDK (Python)' };

export async function fleetSnapshot(label: VoiceLabeler): Promise<FleetSession[]> {
  const dir = join(CLAUDE, 'sessions');
  // Only the <pid>.json registry entries; the .key files beside them are secrets and are never read.
  const entries = (await readdir(dir).catch(() => [] as string[])).filter((f) => /^\d+\.json$/.test(f));
  const sessions = await Promise.all(entries.map(async (f): Promise<FleetSession | undefined> => {
    let reg: any;
    try {
      reg = JSON.parse(await readFile(join(dir, f), 'utf8'));
    } catch {
      return undefined;
    }
    if (!reg.pid || !reg.sessionId || !alive(reg.pid)) return undefined;
    const transcript = await findTranscript(reg.sessionId);
    const parsed = transcript ? await parseTranscript(transcript).catch(() => ({ recent: [] }) as Parsed) : { recent: [] };
    const { agents, total } = transcript ? await readAgents(transcript) : { agents: [], total: 0 };
    const voice = label(reg.sessionId);
    const lastActivity = transcript ? (await stat(transcript)).mtimeMs : reg.updatedAt;
    return {
      pid: reg.pid,
      sessionId: reg.sessionId,
      name: reg.name ?? basename(reg.cwd ?? ''),
      cwd: reg.cwd ?? '',
      folder: basename(reg.cwd ?? ''),
      source: voice?.source ?? ENTRYPOINTS[reg.entrypoint] ?? reg.entrypoint ?? 'unknown',
      voiceLabel: voice?.label,
      status: reg.status ?? 'unknown',
      startedAt: reg.startedAt ?? 0,
      updatedAt: Math.max(lastActivity ?? 0, reg.statusUpdatedAt ?? 0),
      lastPrompt: parsed.lastPrompt,
      lastText: parsed.lastText,
      recent: parsed.recent,
      agents,
      agentsTotal: total,
    };
  }));
  return sessions
    .filter((s): s is FleetSession => !!s)
    .sort((a, b) => Number(b.status === 'busy') - Number(a.status === 'busy') || b.updatedAt - a.updatedAt);
}
