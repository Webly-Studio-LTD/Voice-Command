import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { resolve } from 'node:path';

/** Why an action needs a spoken yes. `spoken` is phrased to follow "<project> wants to ...". */
export interface Risk {
  reason: string;
  spoken: string;
}

const PROTECTED_BRANCHES = new Set(['main', 'master']);

function currentBranch(cwd: string): string | undefined {
  try {
    return execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd, encoding: 'utf8', timeout: 3000 }).trim();
  } catch {
    return undefined;
  }
}

/** Split a shell command into simple segments on && || ; | and newlines. Quotes are not parsed; that errs towards gating. */
const segments = (cmd: string) => cmd.split(/&&|\|\||[;|\n]/).map((s) => s.trim()).filter(Boolean);

/** Commands that run other commands we can't see into. If one mentions anything risky, gate it. */
const INDIRECTION = /\$\(|`|\beval\b|\bxargs\b|\bsource\b|\bexec\b|\bosascript\b|\b(python[\d.]*|node|deno|bun|perl|ruby|php|(ba|z|da|k|fi)?sh)\b[^|;&]*\s-(\w*[ce]\w*|-eval|-print)\b/;
const RISKY_WORD = /\b(rm|rmdir|unlink|trash|push|reset|clean|deploy|publish|submit|migration|--prod|-delete|delete|drop)\b/i;

const expandPath = (p: string, cwd: string) => resolve(cwd, p.replace(/^~(?=\/|$)/, homedir()).replace(/^["']|["']$/g, ''));

function gitPushRisk(seg: string, cwd: string): Risk | null {
  // git, then only global options (-C dir, -c k=v, --flag[=x]), then push.
  const m = seg.match(/(?:^|[\s/])git((?:\s+(?:-[cC]\s+\S+|--?[\w-]+(?:=\S+)?))*)\s+push\b(.*)$/);
  if (!m) return null;
  const globals = m[1];
  // Options that can change where a push lands make the target unknowable from here.
  if (/--git-dir|--work-tree|-c\s+(push|remote|alias|branch)\./i.test(globals) || (globals.match(/\s-C\s/g) ?? []).length > 1) {
    return { reason: 'git push to an unknown branch', spoken: 'push to git' };
  }
  const dashC = globals.match(/\s-C\s+(\S+)/);
  const repoDir = dashC ? expandPath(dashC[1], cwd) : cwd;
  const args = m[2].trim().split(/\s+/).filter(Boolean);
  if (args.some((a) => a === '-f' || a.startsWith('--force') || /^\+/.test(a) || /^-[a-z]*f[a-z]*$/.test(a))) {
    return { reason: 'force push', spoken: 'force push' };
  }
  if (args.includes('--delete') || args.includes('-d')) return { reason: 'delete remote branch', spoken: 'delete a remote branch' };
  const positional = args.filter((a) => !a.startsWith('-'));
  const refspecs = positional.slice(1);
  const branch = () => currentBranch(repoDir);
  const targets = refspecs.length
    ? refspecs.map((r) => {
        const dest = (r.includes(':') ? r.split(':')[1] : r).replace(/^refs\/heads\//, '');
        return dest === 'HEAD' ? branch() : dest;
      })
    : [args.includes('--all') || args.includes('--mirror') ? 'main' : branch()];
  if (targets.some((t) => !t)) return { reason: 'git push to an unknown branch', spoken: 'push to git' };
  const hit = targets.find((t) => PROTECTED_BRANCHES.has(t!));
  return hit ? { reason: `git push to ${hit}`, spoken: `push to ${hit}` } : null;
}

const BASH_RULES: Array<[RegExp, Risk]> = [
  [/(^|[\s/("'])(rm|rmdir|unlink|trash|shred)["']?\s/, { reason: 'delete files', spoken: 'delete files' }],
  [/\bgit\s+rm\b/, { reason: 'delete files', spoken: 'delete files' }],
  [/\bgit\s+clean\b.*\s-[a-z]*f/, { reason: 'delete untracked files', spoken: 'delete untracked files' }],
  [/\bfind\b.*\s-delete\b/, { reason: 'delete files', spoken: 'delete files' }],
  [/\bgit\s+reset\s+--hard\b/, { reason: 'discard changes', spoken: 'hard reset and discard changes' }],
  [/\bgit\s+branch\s+-D\b/, { reason: 'delete branch', spoken: 'delete a branch' }],
  [/\bvercel\b.*(\s--prod\b|\s--production\b|\spromote\b)/, { reason: 'production deploy', spoken: 'deploy to production on Vercel' }],
  [/\bnetlify\s+deploy\b.*--prod/, { reason: 'production deploy', spoken: 'deploy to production on Netlify' }],
  [/\b(firebase\s+deploy|fly\s+deploy|railway\s+up)\b/, { reason: 'production deploy', spoken: 'deploy to production' }],
  [/\beas\s+submit\b/, { reason: 'store submission', spoken: 'submit a build to the app store' }],
  [/\beas\s+update\b/, { reason: 'OTA update', spoken: 'push an over-the-air update' }],
  [/\bfastlane\b/, { reason: 'store submission', spoken: 'run fastlane' }],
  [/\bnpm\s+publish\b/, { reason: 'publish package', spoken: 'publish to npm' }],
  [/\bsupabase\s+(db\s+(push|reset)|migration\s+(up|repair)|functions\s+deploy)\b/, { reason: 'Supabase migration/deploy', spoken: 'change the Supabase database' }],
  [/\bstripe\b.*--live\b/, { reason: 'live Stripe call', spoken: 'call live Stripe' }],
];

const MCP_RULES: Array<[RegExp, Risk]> = [
  [/apply_migration|deploy_edge_function|merge_branch|reset_branch/, { reason: 'Supabase migration/deploy', spoken: 'change the Supabase database' }],
  [/^(buy_|purchase)|create_payment|create_refund|create_invoice|create_subscription|confirm_cost|^create_project$|create_or_transfer_domain/, { reason: 'spend money', spoken: 'spend money' }],
  [/(^|_)(deploy|promote|rollback)(_|$)|create_deployment/, { reason: 'production deploy', spoken: 'deploy' }],
  [/push_files|create_or_update_file|merge_pull_request|delete_file|delete_repository/, { reason: 'write to GitHub', spoken: 'write to GitHub' }],
  [/(^|_)(delete|trash)(_|$)|pause_project|restore_project/, { reason: 'delete or change infrastructure', spoken: 'delete something' }],
  [/^(send_message|send_email|forward|reply)$/, { reason: 'send a message', spoken: 'send a message' }],
];

const WRITE_SQL = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke)\b/i;

/** Returns why a tool call needs spoken confirmation, or null if it can run. */
export function assessRisk(toolName: string, input: unknown, cwd: string): Risk | null {
  const inp = (input ?? {}) as Record<string, unknown>;
  if (toolName === 'Bash' && typeof inp.command === 'string') {
    if (INDIRECTION.test(inp.command) && RISKY_WORD.test(inp.command)) {
      return { reason: 'indirect command touching something risky', spoken: 'run a command I can\'t fully check' };
    }
    // A cd may or may not have run (|| , ;), so a push is checked against every directory it could be in.
    const dirs = [cwd];
    for (const seg of segments(inp.command)) {
      const cd = seg.match(/^cd\s+(\S+)$/);
      if (cd) {
        dirs.push(expandPath(cd[1], dirs.at(-1)!));
        continue;
      }
      for (const dir of dirs) {
        const push = gitPushRisk(seg, dir);
        if (push) return push;
      }
      for (const [re, risk] of BASH_RULES) if (re.test(seg)) return risk;
    }
    return null;
  }
  if (toolName.startsWith('mcp__')) {
    const name = toolName.split('__').slice(2).join('__');
    if (/execute_sql/.test(name)) {
      return typeof inp.query === 'string' && WRITE_SQL.test(inp.query) ? { reason: 'write SQL', spoken: 'change the database' } : null;
    }
    for (const [re, risk] of MCP_RULES) if (re.test(name)) return risk;
  }
  return null;
}

/** Describe the tool call for the on-screen log. */
export function describeCall(toolName: string, input: unknown): string {
  const inp = (input ?? {}) as Record<string, unknown>;
  const detail = inp.command ?? inp.file_path ?? inp.url ?? inp.query ?? inp.pattern ?? inp.description ?? inp.message;
  const s = typeof detail === 'string' ? detail : JSON.stringify(input ?? {});
  return `${toolName}: ${s.length > 160 ? s.slice(0, 157) + '…' : s}`;
}

const YES = /\b(yes|yeah|yep|yup|confirm(ed)?|approve(d)?|go ahead|do it|allow( it)?|ok(ay)?|sure|proceed|ship it)\b/i;
const NO = /\b(no|nope|don'?t|do not|cancel|stop|deny|block|wait|hold on|never)\b/i;

/**
 * The orchestrator can only approve a risky action when the user's own latest words say yes.
 * This stops a model, or text it read from a worker, from approving on the user's behalf.
 */
export function utteranceApproves(utterance: string): boolean {
  return YES.test(utterance) && !NO.test(utterance);
}

const blocked4 = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) {
  blocked4.addSubnet(net, bits, 'ipv4');
}
// IPv6 is deny-by-default: only global unicast (2000::/3), minus ranges that tunnel or embed IPv4.
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const tunnel6 = new BlockList();
for (const [net, bits] of [['2002::', 16], ['2001::', 32], ['2001:db8::', 32], ['2001:10::', 28], ['2001:20::', 28]] as const) tunnel6.addSubnet(net, bits, 'ipv6');

/** True for anything that isn't a public unicast address (loopback, private, link-local, CGNAT, tunnels…). */
export function isPrivateIp(ip: string): boolean {
  const v = ip.toLowerCase();
  // IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:7f00:1): judge the embedded IPv4.
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)?.[1] ??
    (([hi, lo]) => (hi === undefined ? undefined : `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`))(
      (v.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)?.slice(1) ?? []).map((h) => parseInt(h, 16)));
  if (mapped) return isPrivateIp(mapped);
  if (isIP(v) === 4) return blocked4.check(v, 'ipv4');
  if (isIP(v) === 6) return !global6.check(v, 'ipv6') || tunnel6.check(v, 'ipv6');
  return true;
}

/**
 * Research may only reach public web pages: http(s), and a host that resolves only to public addresses
 * (so a public-looking name pointing at 127.0.0.1 is refused too).
 */
export async function isPublicWebUrl(raw: unknown): Promise<boolean> {
  if (typeof raw !== 'string') return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host || host === 'localhost' || /\.(localhost|local|internal|lan|home)$/.test(host)) return false;
  if (isIP(host)) return !isPrivateIp(host);
  if (!host.includes('.')) return false;
  try {
    const addrs = await lookup(host, { all: true });
    return addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address));
  } catch {
    return false;
  }
}
