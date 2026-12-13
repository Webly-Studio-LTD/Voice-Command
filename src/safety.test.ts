import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { assessRisk, isPublicWebUrl, utteranceApproves } from './safety.ts';
import { resolveProject } from './config.ts';

const repo = (branch: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'vc-safety-'));
  execFileSync('git', ['init', '-q', '-b', branch], { cwd: dir });
  return dir;
};
const bash = (command: string, cwd = '/') => assessRisk('Bash', { command }, cwd)?.reason ?? null;

test('deleting files is gated', () => {
  assert.equal(bash('rm -rf dist'), 'delete files');
  assert.equal(bash('npm run build && rm foo.txt'), 'delete files');
  assert.equal(bash('find . -name "*.log" -delete'), 'delete files');
  assert.equal(bash('git clean -fd'), 'delete untracked files');
  assert.equal(bash('docker run --rm node:22 node -v'), null);
  assert.equal(bash('ls -la && npm test'), null);
});

test('git push: main, master and force are gated; feature branches are not', () => {
  const onMain = repo('main');
  const onFeature = repo('feature-x');
  assert.equal(bash('git push origin main', onFeature), 'git push to main');
  assert.equal(bash('git push origin HEAD:master', onFeature), 'git push to master');
  assert.equal(bash('git push', onMain), 'git push to main');
  assert.equal(bash('git push', onFeature), null);
  assert.equal(bash('git push -u origin feature-x', onFeature), null);
  assert.equal(bash('git push --force origin feature-x', onFeature), 'force push');
  assert.equal(bash('git push -f', onFeature), 'force push');
  assert.equal(bash('git push origin +feature-x', onFeature), 'force push');
  assert.equal(bash('git status && git commit -m "x" && git push origin main', onFeature), 'git push to main');
});

test('wrapped, path-qualified and cd-relative commands are still caught', () => {
  const onMain = repo('main');
  const onFeature = repo('feature-x');
  assert.equal(bash('/bin/rm -rf build'), 'delete files');
  assert.equal(bash('(rm -rf build)'), 'delete files');
  assert.equal(bash('sh -c "rm -rf build"'), 'indirect command touching something risky');
  assert.equal(bash('eval "git push origin main"'), 'indirect command touching something risky');
  assert.equal(bash('echo $(date)'), null);
  assert.equal(bash('git -c user.name=x push origin main', onFeature), 'git push to main');
  assert.equal(bash(`git -C ${onMain} push`, onFeature), 'git push to main');
  assert.equal(bash(`cd ${onMain} && git push`, onFeature), 'git push to main');
  assert.equal(bash('git commit -m "push the fix"', onMain), null);
  assert.equal(bash(`cd ${onFeature} || git push`, onMain), 'git push to main');
  assert.equal(bash('git -c push.default=current -c remote.origin.push=HEAD:main push', onFeature), 'git push to an unknown branch');
  assert.equal(bash('git --git-dir=/other/.git push', onFeature), 'git push to an unknown branch');
  assert.equal(bash('bash -lc "rm -rf build"'), 'indirect command touching something risky');
  assert.equal(bash(`python3 -c "import shutil; shutil.rmtree('x')"`), null);
  assert.equal(bash(`node -e "require('fs').rmSync('x',{recursive:true})"`), null);
  assert.equal(bash(`node -e "require('child_process').execSync('git push origin main')"`), 'indirect command touching something risky');
  assert.equal(bash(`"rm" -rf build`), 'delete files');
  assert.equal(bash(`python3 -u -c "import os; os.system('git push origin main')"`), 'indirect command touching something risky');
  assert.equal(bash(`bash --norc -c "git push origin main"`), 'indirect command touching something risky');
});

test('research may only open public web pages', async () => {
  assert.ok(await isPublicWebUrl('https://example.com/'));
  assert.ok(await isPublicWebUrl('https://8.8.8.8/'));
  assert.ok(await isPublicWebUrl('https://[2606:4700:4700::1111]/'));
  for (const bad of ['file:///etc/passwd', 'http://localhost:4317/', 'http://localhost.:4317/', 'http://127.0.0.1/', 'http://192.168.1.10/', 'http://10.0.0.1/', 'http://100.64.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'javascript:alert(1)', 'http://router/', 'http://169.254.169.254/', 'http://localtest.me/', 'http://[64:ff9b::7f00:1]/', 'http://[2002:7f00:1::]/', 'http://[::7f00:1]/', 'http://[fe80::1]/', 'http://224.0.0.1/']) {
    assert.ok(!(await isPublicWebUrl(bad)), bad);
  }
});

test('production deploys and migrations are gated', () => {
  assert.equal(bash('vercel deploy --prod'), 'production deploy');
  assert.equal(bash('npx vercel --prod --yes'), 'production deploy');
  assert.equal(bash('vercel deploy'), null);
  assert.equal(bash('supabase db push'), 'Supabase migration/deploy');
  assert.equal(bash('eas submit -p ios'), 'store submission');
  assert.equal(bash('eas build --local'), null);
});

test('MCP tools: writes gated, reads not', () => {
  const mcp = (name: string, input: unknown = {}) => assessRisk(name, input, '/')?.reason ?? null;
  assert.equal(mcp('mcp__supabase__apply_migration'), 'Supabase migration/deploy');
  assert.equal(mcp('mcp__supabase__execute_sql', { query: 'select * from users' }), null);
  assert.equal(mcp('mcp__supabase__execute_sql', { query: 'DROP TABLE users' }), 'write SQL');
  assert.equal(mcp('mcp__claude_ai_Vercel__list_deployments'), null);
  assert.equal(mcp('mcp__claude_ai_Vercel__get_deployment'), null);
  assert.equal(mcp('mcp__claude_ai_Vercel__create_deployment'), 'production deploy');
  assert.equal(mcp('mcp__claude_ai_Vercel__buy_domain'), 'spend money');
  assert.equal(mcp('mcp__claude_ai_Vercel__get_purchase_quote'), null);
  assert.equal(mcp('mcp__github__merge_pull_request'), 'write to GitHub');
  assert.equal(mcp('mcp__claude_ai_Gmail__send_message'), 'send a message');
  assert.equal(mcp('Read', { file_path: '/etc/hosts' }), null);
});

test('only a clear spoken yes approves', () => {
  for (const yes of ['yes', 'Yeah go ahead', 'ok do it', 'confirm', 'yep push it']) assert.ok(utteranceApproves(yes), yes);
  for (const no of ['no', "don't do that", 'yes, no wait', 'what is it doing', 'cancel that', 'hold on']) assert.ok(!utteranceApproves(no), no);
});

test('spoken project names resolve fuzzily', () => {
  const projects = [
    { name: 'Orchard', path: '/a', aliases: ['orchid'] },
    { name: 'Tide Tracker', path: '/b', aliases: ['TT'] },
  ];
  assert.equal(resolveProject(projects, 'Orchid')?.name, 'Orchard');
  assert.equal(resolveProject(projects, 'tide tracker')?.name, 'Tide Tracker');
  assert.equal(resolveProject(projects, 'T.T.')?.name, 'Tide Tracker');
  assert.equal(resolveProject(projects, 'kestrel'), undefined);
});
