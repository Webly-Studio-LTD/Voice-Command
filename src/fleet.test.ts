import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summariseTranscript } from './fleet.ts';

const line = (o: unknown) => JSON.stringify(o);
const user = (content: unknown, extra = {}) => line({ type: 'user', message: { role: 'user', content }, ...extra });
const assistant = (content: unknown[], stop_reason: string | null = null) =>
  line({ type: 'assistant', timestamp: '2026-10-21T14:00:00Z', message: { role: 'assistant', content, stop_reason } });

test('picks the last real prompt, skipping harness plumbing and tool results', () => {
  const p = summariseTranscript([
    user('fix the login bug'),
    user('<command-name>/clear</command-name>'),
    user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }]),
    user('reminder', { isMeta: true }),
  ]);
  assert.equal(p.lastPrompt, 'fix the login bug');
});

test('collects tool calls and the last reply', () => {
  const p = summariseTranscript([
    assistant([{ type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }], 'tool_use'),
    assistant([{ type: 'text', text: 'All green.' }], 'end_turn'),
  ]);
  assert.deepEqual(p.recent.map((r) => r.text), ['Bash: npm test']);
  assert.equal(p.lastText, 'All green.');
});

test('an agent is finished after end_turn or a handback, not mid-tool', () => {
  assert.equal(summariseTranscript([assistant([{ type: 'tool_use', name: 'Read', input: {} }], 'tool_use')]).finished, false);
  assert.equal(summariseTranscript([assistant([{ type: 'text', text: 'Done.' }], 'end_turn')]).finished, true);
  assert.equal(summariseTranscript([assistant([{ type: 'tool_use', name: 'SubagentHandback', input: { message: 'report' } }], 'tool_use')]).finished, true);
  assert.equal(summariseTranscript(['{not json', assistant([{ type: 'text', text: 'x' }], 'end_turn')]).finished, true);
});
