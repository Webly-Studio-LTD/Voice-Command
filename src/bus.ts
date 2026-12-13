import { EventEmitter } from 'node:events';

export type LogKind = 'user' | 'assistant' | 'tool' | 'event' | 'error';

export interface LogEntry {
  ts: number;
  kind: LogKind;
  text: string;
  sessionId?: string;
}

/** Messages pushed to every connected UI client. */
export type ServerMessage =
  | { type: 'log'; entry: LogEntry }
  | { type: 'say'; text: string; kind: 'reply' | 'announce' }
  | { type: 'sessions'; sessions: unknown[] }
  | { type: 'confirmations'; items: unknown[] }
  | { type: 'orchestrator'; state: 'idle' | 'thinking' }
  | { type: 'config'; voice: unknown; projects: string[] };

class Bus extends EventEmitter {
  send(msg: ServerMessage) {
    this.emit('message', msg);
  }
  log(kind: LogKind, text: string, sessionId?: string) {
    this.send({ type: 'log', entry: { ts: Date.now(), kind, text, sessionId } });
  }
  /**
   * Something worth saying out loud that the user didn't directly ask for. `forOrchestrator` is the
   * version the orchestrator sees: fixed wording only, never text a worker wrote, since worker output
   * can carry injected instructions.
   */
  announce(text: string, forOrchestrator: string) {
    this.send({ type: 'say', text, kind: 'announce' });
    this.log('event', text);
    this.emit('orchestrator-event', forOrchestrator);
  }
}

export const bus = new Bus();
