import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { GitHub } from '../../../dist/runtime/github.js';
import { DEFAULT_FACTORY_YAML } from '../../../dist/runtime/config.js';

const bundled = await build({
  stdin: { contents: "export { FactoryWorkflow } from './workflow.ts'; export { cleanupRun } from './dispatcher.ts';", resolveDir: fileURLToPath(new URL('..', import.meta.url)) }, bundle: true, write: false,
  format: 'esm', platform: 'node', banner: { js: `import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});` }, plugins: [{ name: 'workflow-mocks', setup(builder) {
    builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'workers', namespace: 'mock' }));
    builder.onResolve({ filter: /\/execution\.js$/ }, () => ({ path: 'execution', namespace: 'mock' }));
    builder.onLoad({ filter: /.*/, namespace: 'mock' }, ({ path }) => ({ contents: path === 'workers'
      ? 'export class WorkflowEntrypoint { constructor(ctx, env) { this.env = env; } }'
      : 'export const executeIssue = (...args) => globalThis.__lifecycle.execute(...args); export const publishIssueBranch = (...args) => globalThis.__lifecycle.publish(...args); export const destroyRunSandbox = (...args) => globalThis.__lifecycle.destroy(...args);' }));
  } }],
});
const { FactoryWorkflow, cleanupRun } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);

for (const failExecution of [false, true]) test(`workflow ${failExecution ? 'classifies execution failure and cleans up' : 'freezes inputs and persists PR before completion'}`, async t => {
  const item = { run_id: 'run1', repository_id: 1, issue_number: 7, delivery_id: 'delivery', status: 'running', config_json: DEFAULT_FACTORY_YAML, cleanup_pending: 0 };
  const repo = { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' };
  const sqls = [];
  const env = { DB: { prepare(sql) { let args = []; return { bind(...values) { args = values; return this; },
    async first() { return sql.includes('FROM repositories') ? repo : item; },
    async run() {
      sqls.push(sql);
      if (sql.includes('SET pr_url')) Object.assign(item, { pr_url: args[0], branch: args[1], base: args[2], outcome: 'pr_created' });
      if (sql.includes('SET status = ?')) { if (args[0] === 'completed') assert.ok(item.pr_url); item.status = args[0]; item.error = args[3]; item.cleanup_pending = args[4]; }
      if (sql.includes('SET cleanup_pending = 0')) item.cleanup_pending = 0;
      return { meta: { changes: 1 } };
    } }; } } };
  let executed = 0, published = 0, destroyed = 0;
  globalThis.__lifecycle = { async execute(_env, id, actualRepo, issue, config) {
    executed++; assert.equal(id, 'run1'); assert.equal(actualRepo.repository_id, 1); assert.equal(issue.title, 'Fix this'); assert.equal(config.version, 1);
    if (failExecution) throw new Error('secret-token-must-not-persist');
    return { branch: 'shrimp/issue-7-run1', base: 'main', summary: '</pre><script>untrusted</script>' };
  }, async publish(_env, id, actualRepo, branch) { assert.equal(id, 'run1'); assert.equal(actualRepo.repository_id, 1); assert.equal(branch, 'shrimp/issue-7-run1'); published++; },
  async destroy(_env, id) { assert.equal(id, 'run1'); destroyed++; } };
  t.after(() => delete globalThis.__lifecycle);
  // Mock the bundled GitHub at the HTTP boundary; use a valid JWT signer only for token exchange.
  const { generateKeyPairSync } = await import('node:crypto');
  env.GITHUB_APP_ID = '123'; env.GITHUB_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    requests.push({ url, init });
    if (url.endsWith('/access_tokens')) return Response.json({ token: 'token', expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (url.includes('/commits/')) return Response.json({ sha: 'a'.repeat(40) });
    if (url.includes('/contents/')) { assert.match(url, /ref=a{40}$/); return Response.json({ type: 'file', encoding: 'base64', content: btoa(DEFAULT_FACTORY_YAML), size: 200 }); }
    if (url.endsWith('/repos/owner/repo')) return Response.json({ id: 1, default_branch: 'main' });
    if (/\/issues\/7$/.test(url)) return Response.json({ state: 'open', labels: [{ name: 'shrimp:ready' }], title: 'Fix this', body: 'Implement it' });
    if (url.includes('/pulls?')) return Response.json([]);
    if (url.endsWith('/pulls')) return Response.json({ html_url: 'https://github.com/owner/repo/pull/1', head: { ref: 'shrimp/issue-7-run1' }, base: { ref: 'main' } });
    if (url.includes('/comments') && init.method === 'GET') return Response.json([]);
    return Response.json({});
  });
  const options = new Map();
  const execution = new FactoryWorkflow({}, env).run({ payload: { runId: 'run1' } }, { async do(name, settings, action) { options.set(name, settings); return action(); } });
  if (failExecution) await assert.rejects(execution, /workflow_step_failed/);
  else await execution;
  assert.equal(executed, 1); assert.equal(destroyed, 1); assert.equal(item.status, failExecution ? 'failed' : 'completed'); assert.equal(item.cleanup_pending, 0);
  assert.equal(options.get('execute-issue').retries.limit, 0); assert.equal(options.get('execute-issue').timeout, '45 minutes');
  assert.equal(published, failExecution ? 0 : 1);
  if (!failExecution) assert.equal(options.get('push-feature-branch').retries.limit, 3);
  if (failExecution) {
    assert.equal(item.error, 'execution_failed');
    assert.ok(!JSON.stringify(item).includes('secret-token'));
    assert.ok(!requests.some(r => r.url.includes('/pulls')));
    return;
  }
  const body = JSON.parse(requests.find(r => r.url.endsWith('/pulls')).init.body).body;
  assert.match(body, /Closes #7/); assert.ok(!body.includes('<script>')); assert.match(body, /Validation/);
  assert.ok(requests.some(r => r.init.body?.includes('shrimp:review')));
  assert.ok(sqls.findIndex(sql => sql.includes('SET pr_url')) < sqls.findIndex(sql => sql.includes('SET status = ?')));
});

for (const failure of ['destroy', 'remove', 'add']) test(`cleanup retries independently after ${failure} failure`, async t => {
  const item = { run_id: 'run1', repository_id: 1, issue_number: 7, status: 'failed', cleanup_pending: 1 };
  const repo = { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' };
  let failing = true, destroyed = 0, cleared = 0;
  const env = { DB: { prepare(sql) { return {
    bind() { return this; },
    async first() { return repo; },
    async run() {
      assert.match(sql, /SET cleanup_pending = 0/);
      cleared++; item.cleanup_pending = 0;
    },
  }; } } };
  globalThis.__lifecycle = { async destroy(_env, id) {
    assert.equal(id, item.run_id); destroyed++;
    if (failing && failure === 'destroy') throw new Error('destroy unavailable');
  } };
  t.after(() => delete globalThis.__lifecycle);
  const { generateKeyPairSync } = await import('node:crypto');
  env.GITHUB_APP_ID = '123'; env.GITHUB_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const labels = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    if (url.endsWith('/access_tokens')) return Response.json({ token: 'token', expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (init.method === 'DELETE') {
      assert.match(url, /\/labels\/shrimp%3Ain-progress$/);
      labels.push('remove');
    } else {
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { labels: ['shrimp:failed'] });
      labels.push('add');
    }
    return Response.json({}, { status: failing && failure === labels.at(-1) ? 500 : 200 });
  });
  await assert.rejects(cleanupRun(env, item), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 1);
    return true;
  });
  assert.equal(destroyed, 1);
  assert.deepEqual(labels, ['remove', 'add']);
  assert.equal(item.cleanup_pending, 1);
  assert.equal(cleared, 0);

  failing = false;
  await cleanupRun(env, item);
  assert.equal(destroyed, 2);
  assert.deepEqual(labels, ['remove', 'add', 'remove', 'add']);
  assert.equal(item.cleanup_pending, 0);
  assert.equal(cleared, 1);
});

test('PR retry finds closed PR and never posts another', async () => {
  const requests = [];
  const pr = { number: 1, html_url: 'https://github.com/owner/repo/pull/1', state: 'closed', head: { ref: 'shrimp/issue-7-run1' }, base: { ref: 'main' } };
  const github = new GitHub({}, { repository_id: 1, owner: 'owner', name: 'repo' }, async (url, init) => { requests.push({ url, init }); return Response.json([pr]); });
  // Isolate PR semantics from JWT signing.
  github.tokens.set(false, { value: 'token', expires: Date.now() + 3600000 });
  assert.deepEqual(await github.ensurePullRequest(pr.head.ref, 'main', 'title', 'body'), pr);
  assert.equal(requests.length, 1); assert.match(requests[0].url, /state=all/); assert.equal(requests[0].init.method, 'GET');
});

test('git tokens are repository-scoped with separate read/write caches and files use explicit refs', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const env = { GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const requests = [];
  const github = new GitHub(env, { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' }, async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith('/access_tokens')) return Response.json({ token: JSON.parse(init.body).permissions.contents, expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (url.includes('/contents/')) return Response.json({ type: 'file', encoding: 'base64', size: 5, content: btoa('hello') });
    if (url.includes('/commits/')) return Response.json({ sha: 'a'.repeat(40) });
    return Response.json({ id: 1, default_branch: 'release/main' });
  });
  assert.equal(await github.gitToken(false), 'read');
  assert.equal(await github.gitToken(true), 'write');
  assert.equal(await github.gitToken(false), 'read');
  assert.equal(await github.gitToken(true), 'write');
  const tokens = requests.filter(request => request.url.endsWith('/access_tokens'));
  assert.equal(tokens.length, 2);
  for (const request of tokens) {
    const body = JSON.parse(request.init.body);
    assert.deepEqual(body.repository_ids, [1]);
    assert.equal(body.permissions.issues, undefined);
    assert.equal(body.permissions.pull_requests, undefined);
  }
  assert.equal(await github.defaultBranch(), 'release/main');
  assert.deepEqual(await github.baseSnapshot(), { branch: 'release/main', sha: 'a'.repeat(40) });
  assert.match(requests.at(-1).url, /commits\/release%2Fmain$/);
  assert.equal(await github.readFile('trusted/config.yaml', 'pinned-sha'), 'hello');
  assert.match(requests.at(-1).url, /contents\/trusted\/config.yaml\?ref=pinned-sha$/);
});
