import { execFile } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Config, Project } from './config.ts';
import type { FleetSession } from './fleet.ts';

/**
 * The project board: for each configured project, what the Obsidian vault says about it (status,
 * current standing, Traffic Light and Now items), its git state, and the Claude sessions in its folder.
 * Everything here is read-only.
 */

const run = promisify(execFile);

export type Light = 'red' | 'orange' | 'green';

export interface BoardItem {
  light?: Light;
  section: string;
  text: string;
  done?: boolean;
}

export interface GitState {
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  changed: number;
  lastCommitAt?: number;
  lastCommit?: string;
}

export interface ProjectCard {
  name: string;
  path: string;
  light?: Light;
  vault?: { note: string; status?: string; updated?: string; standing?: string; file: string };
  traffic: BoardItem[];
  now: BoardItem[];
  git?: GitState | null;
  sessions: { total: number; busy: number; agentsRunning: number };
}

export interface Board {
  projects: ProjectCard[];
  thisWeek: BoardItem[];
  unassigned: BoardItem[];
  vaultFound: boolean;
}

/** Whether `path` is inside `root` and not in one of the `exclude` folders (case-insensitive, as the Mac's disk is). */
function within(root: string, path: string, exclude: string[]) {
  const inside = relative(root, path);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return false;
  const low = inside.toLowerCase();
  return !exclude.some((d) => low === d || low.startsWith(d + sep));
}

/**
 * The real location of `rel` in the vault, if the board may touch it: inside the vault and outside every
 * `vaultExclude` folder, both as written and after following symlinks. Undefined otherwise, or if it doesn't exist.
 */
async function vaultPath(vaultRoot: string, rel: string, exclude: string[]): Promise<string | undefined> {
  const path = resolve(vaultRoot, rel);
  const written = exclude.map((d) => relative(vaultRoot, resolve(vaultRoot, d)).toLowerCase());
  if (!within(vaultRoot, path, written)) return undefined;
  const [realRoot, real] = await Promise.all([realpath(vaultRoot).catch(() => undefined), realpath(path).catch(() => undefined)]);
  if (!realRoot || !real) return undefined;
  // An excluded folder may itself be a symlink: compare against where it really is too.
  const realExclude = await Promise.all(exclude.map((d) => realpath(resolve(vaultRoot, d)).catch(() => resolve(vaultRoot, d))));
  return within(realRoot, real, [...written, ...realExclude.map((d) => relative(realRoot, d).toLowerCase())]) ? real : undefined;
}

/** Reads a note inside the vault, never outside it or in a `vaultExclude` folder. */
async function readVault(vaultRoot: string, rel: string, exclude: string[] = []): Promise<string | undefined> {
  if (!rel.endsWith('.md')) return undefined;
  const file = await vaultPath(vaultRoot, rel, exclude);
  return file ? readFile(file, 'utf8').catch(() => undefined) : undefined;
}

function frontmatter(md: string): Record<string, string> {
  const m = md.match(/^---\n([\s\S]*?)\n---/);
  const out: Record<string, string> = {};
  for (const line of m?.[1].split('\n') ?? []) {
    const kv = line.match(/^(\w+):\s*(.*?)\s*(#.*)?$/);
    if (kv) out[kv[1]] = kv[2];
  }
  return out;
}

/** Markdown section under `## heading` (up to the next `## `). */
function section(md: string, heading: string): string | undefined {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start === -1) return undefined;
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start + 1, end === -1 ? undefined : end).join('\n').trim();
}

/** Top-level bullet or numbered items in a block, continuation lines folded in. */
function items(block: string): string[] {
  const out: string[] = [];
  for (const line of block.split('\n')) {
    if (/^(- |\d+\. )/.test(line)) out.push(line.replace(/^(- |\d+\. )/, ''));
    else if (out.length && /^\s+\S/.test(line)) out[out.length - 1] += ' ' + line.trim();
  }
  return out.filter((t) => t.trim());
}

/** Wikilinks named in a line (targets, without aliases or headings). */
const links = (t: string) => [...t.matchAll(/\[\[([^\]|#]+)/g)].map((m) => m[1].trim().toLowerCase());

/** Readable text: wikilinks to their label, bold/italics/code marks dropped. */
const plain = (t: string) =>
  t.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1').replace(/\*\*|__|`/g, '').replace(/~~/g, '').trim();

/** First prose paragraph after the frontmatter, breadcrumb and title. */
function firstParagraph(md: string): string | undefined {
  const body = md.replace(/^---\n[\s\S]*?\n---\n/, '');
  return body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !p.startsWith('#') && !/›/.test(p.split('\n')[0]) && !/^[-|>]/.test(p));
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

/** Words that identify a project in a line: its notes' filenames as links, or its name/aliases in plain text. */
interface Matcher {
  name: string;
  notes: Set<string>;
  words: RegExp;
}

function matches(m: Matcher, line: string) {
  return links(line).some((l) => m.notes.has(l)) || m.words.test(plain(line));
}

async function matcher(p: Project, vaultRoot: string | undefined, exclude: string[]): Promise<Matcher> {
  const notes = new Set<string>();
  // Only a note the board may read counts, and only its folder is ever listed.
  const note = vaultRoot && p.vault?.endsWith('.md') ? await vaultPath(vaultRoot, p.vault, exclude) : undefined;
  if (vaultRoot && p.vault && note) {
    const dir = dirname(resolve(vaultRoot, p.vault));
    // A note in a folder of its own name (Projects/Orchard/Orchard.md) brings that folder's notes with it;
    // a single note in a shared folder (Marketing/Website.md) is just itself.
    const own = basename(dir) === basename(p.vault, '.md')
      ? (await readdir(dirname(note)).catch(() => [] as string[])).filter((f) => f.endsWith('.md'))
      : [basename(p.vault)];
    for (const f of own) notes.add(f.replace(/\.md$/, '').toLowerCase());
  }
  const names = [p.name, ...p.aliases].filter((w) => w.length > 3).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return { name: p.name, notes, words: new RegExp(`\\b(${names.join('|')})\\b`, 'i') };
}

const gitCache = new Map<string, { at: number; state: GitState | null }>();

async function gitState(path: string): Promise<GitState | null> {
  const hit = gitCache.get(path);
  if (hit && Date.now() - hit.at < 15_000) return hit.state;
  let state: GitState | null = null;
  try {
    // Local state only: no fetch, so ahead/behind is against the last-fetched upstream.
    const { stdout } = await run('git', ['-C', path, 'status', '--porcelain=v2', '--branch'], { timeout: 4000 });
    const lines = stdout.split('\n');
    const head = lines.find((l) => l.startsWith('# branch.head '))?.slice(14) ?? '?';
    const upstream = lines.find((l) => l.startsWith('# branch.upstream '))?.slice(18);
    const ab = lines.find((l) => l.startsWith('# branch.ab '))?.match(/\+(\d+) -(\d+)/);
    state = {
      branch: head,
      upstream,
      ahead: ab ? Number(ab[1]) : 0,
      behind: ab ? Number(ab[2]) : 0,
      changed: lines.filter((l) => /^[12u?] /.test(l)).length,
    };
    const log = await run('git', ['-C', path, 'log', '-1', '--format=%ct%x09%s'], { timeout: 4000 }).catch(() => undefined);
    const [ts, subject] = log?.stdout.trim().split('\t') ?? [];
    if (ts) {
      state.lastCommitAt = Number(ts) * 1000;
      state.lastCommit = clip(subject ?? '', 90);
    }
  } catch {
    state = null; // not a git repo, or missing
  }
  gitCache.set(path, { at: Date.now(), state });
  return state;
}

const LIGHTS: Light[] = ['red', 'orange', 'green'];

export async function projectBoard(cfg: Config, fleet: FleetSession[]): Promise<Board> {
  const vaultRoot = cfg.vaultPath;
  const vaultFound = !!vaultRoot && (await stat(vaultRoot).then((s) => s.isDirectory(), () => false));
  const exclude = cfg.vaultExclude ?? [];
  const traffic = vaultFound ? await readVault(vaultRoot!, 'Traffic Light.md', exclude) : undefined;
  const now = vaultFound ? await readVault(vaultRoot!, 'Now.md', exclude) : undefined;

  const trafficItems: BoardItem[] = traffic
    ? LIGHTS.flatMap((light) => items(section(traffic, light[0].toUpperCase() + light.slice(1)) ?? '').map((t) => ({ light, section: light, text: t })))
    : [];
  const nowItems: BoardItem[] = now
    ? (now.match(/^## .+$/gm) ?? []).flatMap((h) => {
        const name = h.slice(3).trim();
        return items(section(now, name) ?? '').map((t) => ({ section: name.replace(/ —.*$/, ''), text: t, done: /^\s*~~/.test(t) }));
      })
    : [];

  const claimed = new Set<BoardItem>();
  const projects = await Promise.all(cfg.projects.map(async (p): Promise<ProjectCard> => {
    const m = await matcher(p, vaultFound ? vaultRoot : undefined, exclude);
    const mine = (list: BoardItem[]) => list.filter((it) => matches(m, it.text) && (claimed.add(it), true));
    const t = mine(trafficItems);
    const n = mine(nowItems);

    let vault: ProjectCard['vault'];
    if (vaultFound && p.vault) {
      const md = await readVault(vaultRoot!, p.vault, exclude);
      if (md) {
        const fm = frontmatter(md);
        // Fall back to the note's opening paragraph when it has no Current standing section.
        const standing = section(md, 'Current standing') ?? firstParagraph(md);
        vault = { note: basename(p.vault, '.md'), status: fm.status, updated: fm.updated, standing: standing ? clip(plain(standing), 4000) : undefined, file: resolve(vaultRoot!, p.vault) };
      }
    }

    const here = fleet.filter((s) => s.cwd === p.path || s.cwd.startsWith(p.path + sep));
    return {
      name: p.name,
      path: p.path,
      light: LIGHTS.find((l) => t.some((it) => it.light === l)),
      vault,
      traffic: t.map((it) => ({ ...it, text: clip(plain(it.text), 280) })),
      now: n.map((it) => ({ ...it, text: clip(plain(it.text), 280) })),
      git: await gitState(p.path),
      sessions: {
        total: here.length,
        busy: here.filter((s) => s.status === 'busy').length,
        agentsRunning: here.reduce((k, s) => k + s.agents.filter((a) => a.running).length, 0),
      },
    };
  }));

  const thisWeek = nowItems.filter((it) => /this week/i.test(it.section)).map((it) => ({ ...it, text: clip(plain(it.text), 200) }));
  const unassigned = trafficItems.filter((it) => !claimed.has(it)).map((it) => ({ ...it, text: clip(plain(it.text), 200) }));
  return { projects, thisWeek, unassigned, vaultFound };
}
