import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const asString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** Open a new Terminal window in `cwd`, optionally running a command there. */
export async function openTerminal(cwd: string, command?: string) {
  const shell = `cd ${shQuote(cwd)}${command ? ` && ${command}` : ''}`;
  await run('osascript', ['-e', `tell application "Terminal"\nactivate\ndo script ${asString(shell)}\nend tell`]);
}

export async function openChrome(url: string) {
  const u = new URL(url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http and https URLs can be opened.');
  await run('open', ['-a', 'Google Chrome', u.toString()]);
}
