import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectBoard } from './projects.ts';
import type { Config } from './config.ts';

// A made-up vault: a Traffic Light note, a Now list, one project with a folder of its
// own, one with a single note in a shared folder, and a folder the board must not read.
function vault() {
  const root = mkdtempSync(join(tmpdir(), 'vc-vault-'));
  const put = (rel: string, text: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  put('Traffic Light.md', '## Red\n- [[Plan]] is late\n\n## Green\n- Website copy signed off\n- Something nobody owns\n');
  put('Now.md', '## This week\n- Ship Orchard beta\n');
  put('Projects/Orchard/Orchard.md', '---\nstatus: active\nupdated: 2026-01-01\n---\n# Orchard\n\n## Current standing\nBeta in testing.\n');
  put('Projects/Orchard/Plan.md', '# Plan\n');
  put('Marketing/Website.md', 'The company website.\n');
  put('Marketing/Plan.md', '# Another plan\n');
  put('Private/Secret.md', '## Current standing\nshould never be read\n');
  return root;
}

const cfg = (vaultPath: string, vaultExclude: string[]): Config => ({
  port: 0, orchestratorModel: 'x', workerModel: null,
  voice: { tts: 'browser', browserVoice: 'x', elevenlabsVoiceId: 'x', openaiVoice: 'x' },
  research: { playwright: false }, confirmationTimeoutSec: 1,
  vaultPath, vaultExclude,
  projects: [
    { name: 'Orchard', path: '/nonexistent/orchard', aliases: [], vault: 'Projects/Orchard/Orchard.md' },
    { name: 'Website', path: '/nonexistent/website', aliases: [], vault: 'Marketing/Website.md' },
    { name: 'Hidden', path: '/nonexistent/hidden', aliases: [], vault: 'Private/Secret.md' },
  ],
});

test('a project note in a folder of its own claims that folder’s notes; a shared folder does not', async () => {
  const board = await projectBoard(cfg(vault(), ['Private']), []);
  const [orchard, website] = board.projects;
  assert.equal(orchard.light, 'red'); // [[Plan]] sits in Projects/Orchard/
  assert.equal(orchard.vault?.status, 'active');
  assert.equal(orchard.vault?.standing, 'Beta in testing.');
  assert.deepEqual(orchard.now.map((n) => n.text), ['Ship Orchard beta']);
  assert.equal(website.light, 'green'); // by name, not by Marketing/Plan.md
  assert.deepEqual(board.unassigned.map((u) => u.text), ['Something nobody owns']);
});

test('vaultExclude folders are never read, in any letter case', async () => {
  const board = await projectBoard(cfg(vault(), ['private']), []);
  assert.equal(board.projects[2].vault, undefined);
  const open = await projectBoard(cfg(vault(), []), []);
  assert.match(open.projects[2].vault?.standing ?? '', /never be read/); // proves the note exists
});

test('symlinks are followed before deciding: none can lead out of the vault or into an excluded folder', async () => {
  const root = vault();
  const outside = mkdtempSync(join(tmpdir(), 'vc-outside-'));
  writeFileSync(join(outside, 'Leak.md'), '## Current standing\nfrom outside the vault\n');
  symlinkSync(join(outside, 'Leak.md'), join(root, 'Projects', 'Leak.md'));
  symlinkSync(join(root, 'Private', 'Secret.md'), join(root, 'Projects', 'Alias.md'));
  const c = cfg(root, ['Private']);
  c.projects = [
    { name: 'Leak', path: '/nonexistent/leak', aliases: [], vault: 'Projects/Leak.md' },
    { name: 'Alias', path: '/nonexistent/alias', aliases: [], vault: 'Projects/Alias.md' },
  ];
  const board = await projectBoard(c, []);
  assert.equal(board.projects[0].vault, undefined);
  assert.equal(board.projects[1].vault, undefined);
  // Without the exclusion the alias is readable, so the test above is about the rule, not a broken link.
  const open = await projectBoard({ ...c, vaultExclude: [] }, []);
  assert.match(open.projects[1].vault?.standing ?? '', /never be read/);
});

test('a project whose note is in an excluded folder claims nothing from that folder', async () => {
  const root = vault();
  writeFileSync(join(root, 'Private', 'Private.md'), '# Private\n');
  writeFileSync(join(root, 'Traffic Light.md'), '## Red\n- [[Secret]] is late\n');
  const c = cfg(root, ['Private']);
  c.projects = [{ name: 'Private', path: '/nonexistent/p', aliases: [], vault: 'Private/Private.md' }];
  const board = await projectBoard(c, []);
  assert.equal(board.projects[0].light, undefined); // [[Secret]] would match only by listing Private/
  const open = await projectBoard({ ...c, vaultExclude: [] }, []);
  assert.equal(open.projects[0].light, 'red');
});
