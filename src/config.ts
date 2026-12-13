import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface Project {
  name: string;
  path: string;
  aliases: string[];
  /** Overview note in the vault, relative to vaultPath. */
  vault?: string;
}

export interface Config {
  port: number;
  orchestratorModel: string;
  workerModel: string | null;
  voice: {
    tts: 'browser' | 'elevenlabs' | 'openai';
    browserVoice: string;
    elevenlabsVoiceId: string;
    openaiVoice: string;
  };
  research: { playwright: boolean };
  confirmationTimeoutSec: number;
  vaultPath?: string;
  /** Folders in the vault (relative to vaultPath) the board never reads. */
  vaultExclude?: string[];
  projects: Project[];
}

const expandHome = (p: string) => (p.startsWith('~') ? homedir() + p.slice(1) : p);

/** config.json if you have made one, otherwise the example (with a warning). */
export function configFile() {
  const own = resolve(ROOT, 'config.json');
  if (existsSync(own)) return own;
  console.warn('config.json not found, so config.example.json is used. Copy it to config.json and list your own projects.');
  return resolve(ROOT, 'config.example.json');
}

export function loadConfig(file = configFile()): Config {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Config;
  if (raw.vaultPath) raw.vaultPath = expandHome(raw.vaultPath);
  raw.vaultExclude = raw.vaultExclude ?? [];
  raw.projects = raw.projects.map((p) => ({ ...p, path: expandHome(p.path), aliases: p.aliases ?? [] }));
  return raw;
}

/** Load KEY=value lines from .env into process.env without overriding what is already set. */
export function loadDotEnv(file = resolve(ROOT, '.env')) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Match a spoken project name against names and aliases: exact first, then substring either way. */
export function resolveProject(projects: Project[], spoken: string): Project | undefined {
  const q = norm(spoken);
  if (!q) return undefined;
  const keys = (p: Project) => [p.name, ...p.aliases].map(norm);
  return (
    projects.find((p) => keys(p).includes(q)) ??
    projects.find((p) => keys(p).some((k) => k.includes(q) || q.includes(k)))
  );
}
