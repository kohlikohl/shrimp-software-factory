import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { executeIssue, featureBranch, publishIssueBranch, sandboxId, shellQuote } from '../dist/runtime/execution.js';
import { DEFAULT_FACTORY_YAML, parseConfig } from '../dist/runtime/config.js';
import { AGENT_SCRIPT } from '../dist/runtime/agent-script.js';

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
function fixture(t, failAgent = false) {
  const commands = [], files = new Map(), requests = [], logs = [];
  const env = { GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: privateKey,
    DB: { prepare() { return { bind() { return this; }, async first() { return { issue_number: 7, created_at: 1700000000000 }; } }; } } };
  const repo = { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' };
  const config = DEFAULT_FACTORY_YAML + '\npi:\n  packages: false\n  systemPrompt:\n    file: prompts/shrimp.md\n';
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    requests.push({ url, init });
    if (url.endsWith('/access_tokens')) return Response.json({ token: `github-${JSON.parse(init.body).permissions.contents}-secret`, expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (url.endsWith('/repos/owner/repo')) return Response.json({ id: 1, default_branch: 'main' });
    if (url.includes('/commits/')) return Response.json({ sha: 'a'.repeat(40) });
    assert.match(url, /ref=a{40}$/);
    const content = url.includes('/contents/factory.yaml') ? config : 'Trusted system prompt';
    return Response.json({ type: 'file', encoding: 'base64', content: btoa(content), size: content.length });
  });
  t.mock.method(console, 'log', line => logs.push(line));
  const boxes = new Map();
  const makeBox = sandboxId => ({
    async exec(command, options) {
      commands.push({ command, options, sandboxId });
      if (command.startsWith('runuser')) {
        options.onOutput('stdout', 'arbitrary extension text oauth-secret\n');
        options.onOutput('stdout', '{"type":"tool_execution_start","tool":"read","secret":"oauth-secret"}\n');
        options.onOutput('stdout', '{"type":"assistant_turn","turn":1}\n');
        if (failAgent) return { success: false, exitCode: 1, stdout: '', stderr: 'private provider error' };
      }
      return { success: true, exitCode: 0, stdout: '', stderr: '' };
    },
    async writeFile(path, content, options) {
      if (sandboxId.endsWith('-publish')) {
        assert.equal(path, '/opt/shrimp/change.bundle');
        assert.deepEqual(options, { encoding: 'base64' });
        assert.equal(content, btoa('bundle data'));
      } else files.set(path, content);
    },
    async readFile(path, options) {
      if (path === '/opt/shrimp/change.bundle') {
        assert.deepEqual(options, { encoding: 'base64' });
        return { content: btoa('bundle data') };
      }
      return { content: JSON.stringify({ summary: 'Implemented. npm test passed. oauth-secret' }) };
    },
  });
  const services = { sandbox: async (_env, id) => {
    if (!boxes.has(id)) boxes.set(id, makeBox(id));
    return boxes.get(id);
  }, credential: async (_env, validity) => {
    assert.equal(validity, 50 * 60000);
    return { accessToken: 'oauth-secret', expiresAt: Date.now() + 3600000, provider: 'openai', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' };
  } };
  return { env, repo, commands, files, logs, requests, services, config: parseConfig(config) };
}
test('execution provisions access-only native Pi, freezes trusted refs and separates publication', async t => {
  const f = fixture(t);
  const result = await executeIssue(f.env, 'run1', f.repo, { title: 'Fix a bug', body: 'Untrusted issue' }, f.config, f.services);
  assert.equal(result.branch, 'shrimp/issue-7-run1');
  assert.equal(result.base, 'main');
  assert.equal(result.summary, 'Implemented. npm test passed. [REDACTED]');
  assert.equal(f.files.get('/opt/pi/shrimp-runner.mjs'), AGENT_SCRIPT);
  assert.equal(f.files.get('/opt/shrimp/agent/SYSTEM.md'), 'Trusted system prompt');
  assert.deepEqual(JSON.parse(f.files.get('/opt/shrimp/agent/auth.json')), { openai: { type: 'api_key', key: 'oauth-secret' } });
  const agent = f.commands.find(c => c.command.startsWith('runuser'));
  assert.ok(!JSON.stringify(agent.options.env).includes('secret'));
  assert.equal(agent.options.env.PI_CODING_AGENT_DIR, '/opt/shrimp/agent');
  const kill = f.commands.findIndex(c => c.command.startsWith('pkill'));
  const commit = f.commands.findIndex(c => c.command.includes('commit -m'));
  assert.ok(kill > 0 && commit > kill);
  assert.ok(f.commands.some(c => c.command.includes('rm -f /opt/shrimp/agent/auth.json')));
  assert.ok(!f.commands.some(c => c.command.includes(' push ')));
  assert.ok(!JSON.stringify(f.logs).includes('secret'));
  assert.ok(f.logs.some(c => c.includes('"runId":"run1"')));
  assert.ok(!f.commands.some(c => /oauth-secret|github-secret/.test(c.command)));
  await publishIssueBranch(f.env, 'run1', f.repo, result.branch, f.services);
  const push = f.commands.at(-1);
  assert.match(push.command, /push -- 'https:\/\/github.com\/owner\/repo.git'/);
  assert.ok(!push.command.includes('--force'));
  assert.equal(push.sandboxId, 'run1-publish');
  const writeAuth = `Authorization: Basic ${btoa('x-access-token:github-write-secret')}`;
  assert.equal(push.options.env.GIT_CONFIG_VALUE_0, writeAuth);
  assert.ok(!f.commands.filter(c => c.sandboxId === 'run1').some(c => JSON.stringify(c.options).includes(writeAuth)));
  const publisher = f.commands.filter(c => c.sandboxId === 'run1-publish');
  assert.ok(!publisher.some(c => /runuser|node |npm |submodule update|--recursive/.test(c.command)));
  assert.ok(publisher.some(c => c.command.includes('remote.origin.url')));
  assert.ok(publisher.some(c => c.command.includes('fetch --no-tags --no-recurse-submodules')));
  assert.ok(publisher.some(c => c.command.includes('merge-base --is-ancestor')));
  assert.ok(publisher.some(c => c.command.includes("'refs/shrimp/imported^{tree}'")));
  const rebuild = publisher.find(c => c.command.includes('commit-tree'));
  assert.match(rebuild.command, /-p 'a{40}' -m 'Implement #7 \(run1\)'/);
  assert.equal(rebuild.options.env.GIT_AUTHOR_DATE, '2023-11-14T22:13:20.000Z');
  assert.equal(rebuild.options.env.GIT_COMMITTER_DATE, rebuild.options.env.GIT_AUTHOR_DATE);
  assert.ok(f.commands.some(c => c.sandboxId === 'run1' && c.command.includes("bundle create '/opt/shrimp/change.bundle'") && c.command.includes('-le 33554432')));
  const exchanges = f.requests.filter(r => r.url.endsWith('/access_tokens')).map(r => JSON.parse(r.init.body));
  const gitExchanges = exchanges.filter(r => !r.permissions.issues);
  assert.deepEqual(gitExchanges.map(r => r.permissions.contents), ['read', 'read', 'write']);
  assert.ok(gitExchanges.every(r => !r.permissions.pull_requests));
  assert.ok(exchanges.every(r => r.repository_ids[0] === 1));
});
test('publisher retries use frozen base, stable imported ref and deterministic host commit', async t => {
  const f = fixture(t);
  const services = { ...f.services, snapshot: { branch: 'main', sha: 'b'.repeat(40) } };
  await publishIssueBranch(f.env, 'run1', f.repo, featureBranch(7, 'run1'), services);
  await publishIssueBranch(f.env, 'run1', f.repo, featureBranch(7, 'run1'), services);
  const commits = f.commands.filter(c => c.command.includes('commit-tree'));
  assert.equal(commits.length, 2);
  assert.deepEqual(commits[0], commits[1]);
  assert.match(commits[0].command, /-p 'b{40}'/);
  const imports = f.commands.filter(c => c.command.includes('fetch --no-tags'));
  assert.equal(imports.length, 2);
  assert.ok(imports.every(c => c.command.includes("if ! git") && c.command.includes("show-ref --verify --quiet 'refs/shrimp/imported'")));
  assert.ok(!f.requests.some(r => r.url.includes('/commits/')));
  assert.ok(f.commands.filter(c => c.command.includes(' push ')).every(c => c.sandboxId === 'run1-publish' && !c.command.includes('--force')));
});
test('publisher fails closed before issuing a write credential when imported ancestry validation fails', async t => {
  const f = fixture(t);
  const sandbox = f.services.sandbox;
  f.services.sandbox = async (env, id) => {
    const box = await sandbox(env, id);
    if (!id.endsWith('-publish')) return box;
    return { ...box, async exec(command, options) {
      if (command.includes('merge-base --is-ancestor')) return { success: false, exitCode: 1 };
      return box.exec(command, options);
    } };
  };
  await assert.rejects(publishIssueBranch(f.env, 'run1', f.repo, featureBranch(7, 'run1'), f.services), /Sandbox command failed/);
  assert.ok(!f.requests.filter(r => r.url.endsWith('/access_tokens')).some(r => JSON.parse(r.init.body).permissions.contents === 'write'));
  assert.ok(!f.commands.some(c => c.command.includes(' push ')));
});
test('agent failure kills child processes and removes access credential without committing or pushing', async t => {
  const f = fixture(t, true);
  await assert.rejects(executeIssue(f.env, 'run1', f.repo, {}, f.config, f.services), /Sandbox command failed/);
  assert.ok(f.commands.some(c => c.command.startsWith('pkill')));
  assert.ok(f.commands.some(c => c.command.includes('rm -f /opt/shrimp/agent/auth.json')));
  assert.ok(!f.commands.some(c => c.command.includes('commit -m') || c.command.includes(' push ')));
});
test('sandbox IDs preserve legacy short names and bound long execution/publication identities', async () => {
  for (const id of ['run1', 'run1-publish', 'a'.repeat(63)]) assert.equal(await sandboxId(id), id);
  const run = 'factory-9ca0cecc735942d55a686886b80bd3625ed824abfd506497aa61e97e806363cb';
  const execution = await sandboxId(run), publication = await sandboxId(`${run}-publish`);
  assert.match(execution, /^shrimp-[a-f0-9]{56}$/);
  assert.match(publication, /^shrimp-[a-f0-9]{56}$/);
  assert.notEqual(execution, publication);
  assert.equal(await sandboxId(run), execution);
  assert.equal(await sandboxId(`${run}-publish`), publication);
  assert.notEqual(await sandboxId(`${run.slice(0, -1)}d`), execution);
  assert.equal((await sandboxId('a'.repeat(64))).length, 63);
});

test('real sandbox boundary shares bounded IDs across execution, publication and cleanup', async t => {
  const { build } = await import('esbuild');
  const bundled = await build({
    entryPoints: ['src/runtime/execution.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
    banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` },
    plugins: [{ name: 'sandbox-boundary', setup(builder) {
      builder.onResolve({ filter: /^@cloudflare\/sandbox$/ }, () => ({ path: 'sandbox', namespace: 'mock' }));
      builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'workers', namespace: 'mock' }));
      builder.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({ contents: path === 'sandbox'
        ? 'export const getSandbox = (binding, id, options) => binding(id, options);'
        : 'export class DurableObject {}' }));
    } }],
  });
  const boundary = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
  const f = fixture(t), ids = [], destroyed = [];
  const run = 'factory-9ca0cecc735942d55a686886b80bd3625ed824abfd506497aa61e97e806363cb';
  const execution = await sandboxId(run), publication = await sandboxId(`${run}-publish`);
  const sandbox = f.services.sandbox;
  delete f.services.sandbox;
  f.env.SANDBOX = async (id, options) => {
    assert.ok(id.length <= 63);
    assert.deepEqual(options, { normalizeId: true });
    assert.ok(id === execution || id === publication);
    ids.push(id);
    const box = await sandbox(f.env, id === publication ? 'run1-publish' : 'run1');
    return { ...box, async destroy() { destroyed.push(id); } };
  };
  const result = await boundary.executeIssue(f.env, run, f.repo, { title: 'Fix it' }, f.config, f.services);
  await boundary.publishIssueBranch(f.env, run, f.repo, result.branch, f.services);
  await boundary.destroyRunSandbox(f.env, run);
  assert.deepEqual(ids.slice(0, 3), [execution, execution, publication]);
  // Hashes for independent cleanup sandboxes may resolve in either order.
  assert.deepEqual(ids.slice(3).sort(), [execution, publication].sort());
  assert.deepEqual(destroyed.sort(), [execution, publication].sort());
  assert.equal(result.branch, `shrimp/issue-7-${run}`);

  // A failed destroy must not prevent attempting the other sandbox.
  destroyed.length = 0;
  f.env.SANDBOX = id => ({ async destroy() {
    destroyed.push(id);
    if (id === execution) throw new Error('transient destroy failure');
  } });
  await assert.rejects(boundary.destroyRunSandbox(f.env, run), /Sandbox cleanup failed/);
  assert.deepEqual(destroyed.sort(), [execution, publication].sort());
});

test('branch identity and shell quoting reject publication injection', async t => {
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
  assert.throws(() => featureBranch(7, 'run;evil'), /identity/);
  const f = fixture(t);
  await assert.rejects(publishIssueBranch(f.env, 'run1', f.repo, 'other', f.services), /identity/);
  assert.equal(f.commands.length, 0);
});
