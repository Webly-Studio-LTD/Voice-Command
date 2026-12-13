import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { query, type Query, type SDKUserMessage, type HookCallback, type CanUseTool, type Options } from '@anthropic-ai/claude-agent-sdk';
import { bus } from './bus.ts';
import { AsyncQueue } from './queue.ts';
import { assessRisk, describeCall, isPublicWebUrl } from './safety.ts';
import { ROOT, type Config, type Project } from './config.ts';

export type SessionStatus = 'starting' | 'working' | 'idle' | 'needs_input' | 'awaiting_confirmation' | 'error' | 'stopped';

interface Session {
  id: string;
  label: string;
  kind: 'project' | 'research';
  project: string;
  cwd: string;
  task: string;
  status: SessionStatus;
  startedAt: number;
  updatedAt: number;
  sdkSessionId?: string;
  lastSpoken?: string;
  lastResult?: string;
  activity: string[];
  costUsd: number;
  q: Query;
  input: AsyncQueue<SDKUserMessage>;
}

export interface Confirmation {
  id: string;
  sessionId: string;
  label: string;
  reason: string;
  detail: string;
  createdAt: number;
  resolve: (approved: boolean) => void;
}

const WORKER_APPEND = `
You are being driven by voice through an orchestrator; the user is not watching this terminal.
Work autonomously. Do not ask the user questions mid-task with tools; there is no one to answer them.
When you finish your reply, end it with exactly one final line in one of these forms:
SPOKEN: <one or two sentences, under 30 words, plain speech, no code, paths or markdown, saying what you did and the outcome>
NEEDS_INPUT: <one short spoken question>  (use this instead only if you cannot continue without a decision from the user)
Risky actions (deleting files, pushing to main, force pushes, production deploys, database migrations, spending money) are held for the user's spoken confirmation automatically. Just attempt them when they are genuinely needed; if one is denied, stop and report.`;

const RESEARCH_PROMPT = `You are a research assistant driven by voice. Research the question using web search, web fetch and, if useful, the browser tools.
You are read-only: you can search, fetch pages and navigate the browser, but not click, type or touch local files.
Write a concise answer with the key facts and source URLs. End with exactly one final line:
SPOKEN: <two or three sentences, under 50 words, plain speech, giving the answer>`;

const READ_ONLY_TOOLS = ['WebSearch', 'WebFetch'];
// Browsing only: no clicks, typing, form fills, file uploads or JS evaluation.
const READ_ONLY_BROWSER = new Set(['browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_take_screenshot', 'browser_wait_for', 'browser_tabs', 'browser_close'].map((t) => `mcp__playwright__${t}`));

const MAX_ACTIVITY = 40;

function parseTail(text: string) {
  const needs = text.match(/^\s*NEEDS_INPUT:\s*(.+)$/m);
  const spoken = text.match(/^\s*SPOKEN:\s*(.+)$/m);
  const body = text.replace(/^\s*(SPOKEN|NEEDS_INPUT):.*$/gm, '').trim();
  const fallback = body.split(/(?<=[.!?])\s/)[0]?.slice(0, 200) ?? '';
  return { needsInput: needs?.[1].trim(), spoken: (spoken?.[1] ?? fallback).trim(), body };
}

export class SessionManager {
  private sessions = new Map<string, Session>();
  private confirmations = new Map<string, Confirmation>();
  private confirmSeq = 0;

  constructor(private cfg: Config) {}

  private nextId(project: string) {
    const base = project.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    let n = 1;
    while (this.sessions.has(`${base}-${n}`)) n++;
    return { id: `${base}-${n}`, label: n === 1 ? project : `${project} ${n}` };
  }

  private touch(s: Session, status?: SessionStatus) {
    if (status) s.status = status;
    s.updatedAt = Date.now();
    this.broadcast();
  }

  broadcast() {
    bus.send({ type: 'sessions', sessions: this.list() });
    bus.send({ type: 'confirmations', items: this.pendingConfirmations() });
  }

  list() {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      label: s.label,
      kind: s.kind,
      project: s.project,
      cwd: s.cwd,
      task: s.task,
      status: s.status,
      startedAt: s.startedAt,
      updatedAt: s.updatedAt,
      lastSpoken: s.lastSpoken,
      costUsd: Math.round(s.costUsd * 100) / 100,
      sdkSessionId: s.sdkSessionId,
    }));
  }

  get(id: string) {
    return this.sessions.get(id) ?? [...this.sessions.values()].find((s) => s.label.toLowerCase() === id.toLowerCase());
  }

  pendingConfirmations() {
    return [...this.confirmations.values()].map(({ resolve: _r, ...c }) => c);
  }

  /** The PreToolUse hook: every tool call passes through here, so settings allow-rules can't skip the gate. */
  private gate(s: Session): HookCallback {
    return async (input) => {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const risk = assessRisk(input.tool_name, input.tool_input, s.cwd);
      if (!risk) return {};
      const approved = await this.requestConfirmation(s, risk.reason, risk.spoken, describeCall(input.tool_name, input.tool_input));
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: approved ? 'allow' : 'deny',
          permissionDecisionReason: approved ? 'Approved by the user by voice.' : 'The user blocked this action, or did not answer in time. Do not retry it; stop and report that it was blocked.',
        },
      };
    };
  }

  private requestConfirmation(s: Session, reason: string, spoken: string, detail: string): Promise<boolean> {
    const id = `c${++this.confirmSeq}`;
    return new Promise<boolean>((done) => {
      const timer = setTimeout(() => finish(false, true), this.cfg.confirmationTimeoutSec * 1000);
      const finish = (approved: boolean, timedOut = false) => {
        if (!this.confirmations.delete(id)) return;
        clearTimeout(timer);
        bus.log('event', `${approved ? 'Approved' : timedOut ? 'Timed out' : 'Denied'}: ${detail}`, s.id);
        if (timedOut) bus.announce(`No answer, so I blocked ${s.label}'s request to ${spoken}.`, `${s.label}: approval ${id} timed out and was blocked`);
        if (s.status === 'awaiting_confirmation' && ![...this.confirmations.values()].some((c) => c.sessionId === s.id)) this.touch(s, 'working');
        else this.broadcast();
        done(approved);
      };
      this.confirmations.set(id, { id, sessionId: s.id, label: s.label, reason, detail, createdAt: Date.now(), resolve: finish });
      this.touch(s, 'awaiting_confirmation');
      bus.log('event', `Needs confirmation [${id}] ${reason}: ${detail}`, s.id);
      bus.announce(`${s.label} wants to ${spoken}. Say yes to allow it, or no to block it.`, `${s.label} wants approval: ${reason} (${id})`);
    });
  }

  resolveConfirmation(id: string, approved: boolean): boolean {
    const c = this.confirmations.get(id);
    if (!c) return false;
    c.resolve(approved);
    return true;
  }

  start(project: Project, task: string): string {
    const { id, label } = this.nextId(project.name);
    return this.spawn({ id, label, kind: 'project', project: project.name, cwd: project.path, task });
  }

  research(question: string): string {
    const { id, label } = this.nextId('Research');
    const cwd = resolve(ROOT, 'scratch', 'research');
    mkdirSync(cwd, { recursive: true });
    return this.spawn({ id, label, kind: 'research', project: 'Research', cwd, task: question });
  }

  private spawn(meta: Pick<Session, 'id' | 'label' | 'kind' | 'project' | 'cwd' | 'task'>): string {
    const input = new AsyncQueue<SDKUserMessage>();
    const research = meta.kind === 'research';
    // Fix the session id up front so the dashboard can label this session before its first turn.
    const sdkSessionId = randomUUID();
    const s = { ...meta, status: 'starting', startedAt: Date.now(), updatedAt: Date.now(), activity: [], costUsd: 0, input, sdkSessionId } as unknown as Session;

    const canUseTool: CanUseTool = async (toolName, toolInput) => {
      if (research && !READ_ONLY_TOOLS.includes(toolName) && !READ_ONLY_BROWSER.has(toolName)) {
        return { behavior: 'deny', message: 'Research sessions are read-only.' };
      }
      if (research && 'url' in toolInput && toolInput.url !== undefined && !(await isPublicWebUrl(toolInput.url))) {
        return { behavior: 'deny', message: 'Research can only open public http(s) web pages.' };
      }
      return { behavior: 'allow', updatedInput: toolInput };
    };

    const options: Options = {
      cwd: s.cwd,
      sessionId: sdkSessionId,
      canUseTool,
      permissionMode: 'default',
      hooks: { PreToolUse: [{ hooks: [this.gate(s)], timeout: this.cfg.confirmationTimeoutSec + 30 }] },
      disallowedTools: ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'],
      env: { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'voice-command/0.1' },
      stderr: (d) => {
        if (/error/i.test(d)) bus.log('error', d.trim().slice(0, 300), s.id);
      },
      ...(this.cfg.workerModel ? { model: this.cfg.workerModel } : {}),
      ...(research
        ? {
            tools: READ_ONLY_TOOLS,
            settingSources: [],
            strictMcpConfig: true,
            env: { ...process.env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_AGENT_SDK_CLIENT_APP: 'voice-command/0.1' },
            systemPrompt: RESEARCH_PROMPT,
            mcpServers: this.cfg.research.playwright
              ? { playwright: { command: 'npx', args: ['-y', '@playwright/mcp@0.0.83', '--browser', 'chrome'] } }
              : {},
          }
        : { systemPrompt: { type: 'preset', preset: 'claude_code', append: WORKER_APPEND } }),
    };

    s.q = query({ prompt: input, options });
    this.sessions.set(s.id, s);
    this.push(s, research ? `Research question: ${s.task}` : s.task);
    bus.log('event', `Started ${s.label} in ${s.cwd}: ${s.task}`, s.id);
    void this.consume(s);
    return s.id;
  }

  private push(s: Session, text: string) {
    s.input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
    this.touch(s, 'working');
  }

  private note(s: Session, line: string) {
    s.activity.push(line);
    if (s.activity.length > MAX_ACTIVITY) s.activity.shift();
  }

  private async consume(s: Session) {
    try {
      for await (const m of s.q) {
        if ('session_id' in m && typeof m.session_id === 'string') s.sdkSessionId ??= m.session_id;
        if (m.type === 'assistant') {
          if (s.status === 'idle' || s.status === 'needs_input') this.touch(s, 'working');
          if (m.error) bus.log('error', `API error: ${m.error}`, s.id);
          for (const block of m.message.content) {
            if (block.type === 'tool_use') {
              const line = describeCall(block.name, block.input);
              this.note(s, line);
              bus.log('tool', line, s.id);
            } else if (block.type === 'text' && block.text.trim() && !m.parent_tool_use_id) {
              this.note(s, block.text.trim().slice(0, 300));
            }
          }
        } else if (m.type === 'result') {
          s.costUsd = m.total_cost_usd ?? s.costUsd;
          if (m.subtype === 'success') {
            const { needsInput, spoken, body } = parseTail(m.result);
            s.lastResult = body;
            s.lastSpoken = needsInput ?? spoken;
            bus.log('assistant', m.result, s.id);
            this.touch(s, needsInput ? 'needs_input' : 'idle');
            bus.announce(
              needsInput ? `${s.label} needs input. ${needsInput}` : `${s.label} finished. ${spoken}`,
              needsInput ? `${s.label} has a question for the user (summarise_session to read it)` : `${s.label} finished`,
            );
          } else {
            s.lastSpoken = `stopped with ${m.subtype.replace(/_/g, ' ')}`;
            this.touch(s, 'error');
            bus.announce(`${s.label} ${s.lastSpoken}.`, `${s.label} ${s.lastSpoken}`);
          }
        }
      }
      if (s.status !== 'error') this.touch(s, 'stopped');
    } catch (err) {
      s.lastSpoken = `crashed: ${(err as Error).message}`;
      this.touch(s, s.status === 'stopped' ? 'stopped' : 'error');
      if (s.status === 'error') {
        bus.log('error', `${s.label} ${s.lastSpoken}`, s.id);
        bus.announce(`${s.label} crashed.`, `${s.label} crashed`);
      }
    }
  }

  send(id: string, text: string): boolean {
    const s = this.get(id);
    if (!s || s.status === 'stopped' || s.status === 'error') return false;
    this.push(s, text);
    bus.log('user', `→ ${s.label}: ${text}`, s.id);
    return true;
  }

  async interrupt(id: string): Promise<boolean> {
    const s = this.get(id);
    if (!s || s.status === 'stopped') return false;
    for (const c of this.confirmations.values()) if (c.sessionId === s.id) c.resolve(false);
    await s.q.interrupt().catch(() => undefined);
    this.touch(s, 'idle');
    return true;
  }

  stop(id: string): boolean {
    const s = this.get(id);
    if (!s) return false;
    for (const c of this.confirmations.values()) if (c.sessionId === s.id) c.resolve(false);
    s.status = 'stopped';
    s.input.close();
    s.q.close();
    this.touch(s);
    return true;
  }

  summary(id: string) {
    const s = this.get(id);
    if (!s) return undefined;
    return {
      id: s.id,
      label: s.label,
      project: s.project,
      task: s.task,
      status: s.status,
      runningForMin: Math.round((Date.now() - s.startedAt) / 60000),
      lastSpoken: s.lastSpoken,
      lastResult: s.lastResult?.slice(0, 2000),
      recentActivity: s.activity.slice(-10),
      pendingConfirmations: this.pendingConfirmations().filter((c) => c.sessionId === s.id),
      costUsd: Math.round(s.costUsd * 100) / 100,
    };
  }

  shutdown() {
    for (const s of this.sessions.values()) if (s.status !== 'stopped') this.stop(s.id);
  }
}
