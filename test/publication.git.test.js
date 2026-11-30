import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { featureBranch, publishIssueBranch } from '../dist/runtime/execution.js';

const exec = promisify(execFile);
const cleanGitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
const authorEnv = { GIT_AUTHOR_NAME: 'Untrusted Agent', GIT_AUTHOR_EMAIL: 'agent@example.invalid', GIT_COMMITTER_NAME: 'Untrusted Agent', GIT_COMMITTER_EMAIL: 'agent@example.invalid' };

for (const draft of ['none', 'known', 'fallback']) test(`real Git publication regenerates a trusted deterministic commit (${draft} draft parent)`, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'shrimp-publication-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const remote = join(temp, 'remote.git');
  const source = join(temp, 'run1', 'workspace', 'repo');
  const git = async (cwd, ...args) => (await exec('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd, env: { ...cleanGitEnv, ...authorEnv },
  })).stdout.trim();
  await git(temp, 'init', '--bare', remote);
  await mkdir(source, { recursive: true });
  await mkdir(join(temp, 'run1', 'opt', 'shrimp'), { recursive: true });
  await git(source, 'init', '-b', 'main');
  await writeFile(join(source, 'change.txt'), 'trusted base\n');
  await git(source, 'add', '.');
  await git(source, 'commit', '-m', 'Trusted base');
  const base = await git(source, 'rev-parse', 'HEAD');
  await git(source, 'push', remote, 'main');
  const branch = featureBranch(7, 'run1');
  let parent = base;
  if (draft !== 'none') {
    parent = await git(remote, 'commit-tree', `${base}^{tree}`, '-p', base, '-m', 'Initialize factory draft');
    await git(remote, 'update-ref', `refs/heads/${branch}`, parent);
  }
  await git(source, 'checkout', '-b', branch);
  await writeFile(join(source, 'change.txt'), 'first implementation\n');
  await git(source, 'commit', '-am', 'UNTRUSTED: do not publish this message');
  const sourceTree = await git(source, 'rev-parse', 'HEAD^{tree}');
  const sourceCommit = await git(source, 'rev-parse', 'HEAD');

  const commands = [];
  const boxes = new Map();
  const sandbox = async (_env, id) => {
    if (boxes.has(id)) return boxes.get(id);
    const home = join(temp, id);
    await mkdir(home, { recursive: true });
    const map = value => value.replaceAll('/workspace', join(home, 'workspace')).replaceAll('/opt/shrimp', join(home, 'opt', 'shrimp'));
    const box = {
      async exec(command, options = {}) {
        commands.push({ id, command, env: options.env });
        let local = map(command).replaceAll('https://github.com/owner/repo.git', remote);
        if (process.platform === 'darwin') local = local.replaceAll('stat -c %s', 'stat -f %z');
        try {
          const result = await exec('bash', ['-c', local], { cwd: options.cwd ? map(options.cwd) : home, env: { ...cleanGitEnv, ...options.env } });
          return { success: true, exitCode: 0, stdout: result.stdout, stderr: result.stderr };
        } catch (error) {
          assert.fail(`Local sandbox ${id} command failed: ${command}\n${error.stderr}`);
        }
      },
      async readFile(path, options) { return { content: await readFile(map(path), options?.encoding ?? 'utf8') }; },
      async writeFile(path, content, options) { await writeFile(map(path), content, options?.encoding ?? 'utf8'); },
    };
    boxes.set(id, box);
    return box;
  };
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const createdAt = 1700000000000;
  const env = {
    GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: privateKey,
    DB: { prepare() { return { bind() { return this; }, async first() { return { issue_number: 7, created_at: createdAt }; } }; } },
  };
  const tokenPermissions = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.github.com/app/installations/2/access_tokens');
    const permission = JSON.parse(init.body).permissions.contents;
    tokenPermissions.push(permission);
    return Response.json({ token: `fake-${permission}-token`, expires_at: new Date(Date.now() + 3600000).toISOString() });
  });
  const repo = { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' };
  const services = { sandbox, snapshot: { branch: 'main', sha: base }, ...(draft === 'known' ? { publicationParent: parent } : {}) };
  await publishIssueBranch(env, 'run1', repo, branch, services);
  const published = await git(remote, 'rev-parse', `refs/heads/${branch}`);
  assert.notEqual(published, sourceCommit);
  assert.equal(await git(remote, 'show', '-s', '--format=%B', published), 'Implement #7 (run1)');
  assert.equal(await git(remote, 'show', '-s', '--format=%an <%ae>%n%cn <%ce>', published), 'Shrimp Factory <shrimp-factory[bot]@users.noreply.github.com>\nShrimp Factory <shrimp-factory[bot]@users.noreply.github.com>');
  assert.equal(await git(remote, 'show', '-s', '--format=%P', published), parent);
  assert.equal(await git(remote, 'rev-parse', `${published}^{tree}`), sourceTree);
  assert.equal(await git(remote, 'show', '-s', '--format=%at%n%ct', published), `${createdAt / 1000}\n${createdAt / 1000}`);

  // A retry re-exports the source, but must retain the first publisher import.
  await writeFile(join(source, 'change.txt'), 'later untrusted modification\n');
  await git(source, 'commit', '-am', 'UNTRUSTED later commit');
  assert.notEqual(await git(source, 'rev-parse', 'HEAD^{tree}'), sourceTree);
  await publishIssueBranch(env, 'run1', repo, branch, services);
  assert.equal(await git(remote, 'rev-parse', `refs/heads/${branch}`), published);
  assert.equal(await git(join(temp, 'run1-publish', 'workspace', 'repo'), 'rev-parse', 'refs/shrimp/imported'), sourceCommit);
  const writeAuth = `Authorization: Basic ${btoa('x-access-token:fake-write-token')}`;
  const writeCommands = commands.filter(c => Object.values(c.env ?? {}).includes(writeAuth));
  assert.equal(writeCommands.length, 2);
  assert.ok(writeCommands.every(c => c.id === 'run1-publish' && c.command.includes(' push ')));
  assert.ok(!commands.some(c => c.id === 'run1' && JSON.stringify(c.env).includes(writeAuth)));
  assert.ok(!commands.some(c => c.id === 'run1-publish' && /runuser|node |npm |--force/.test(c.command)));
  assert.deepEqual(tokenPermissions, ['read', 'write', 'read', 'write']);
});
