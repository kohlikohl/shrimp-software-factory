import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generateKeyPairSync, createHmac } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { ConfigError, DEFAULT_FACTORY_YAML, parseConfig } from '../../../dist/runtime/config.js';
import { admit, createRun, workflowId } from '../../../dist/runtime/store.js';
import { dispatch, recover, startRun } from '../../../dist/runtime/dispatcher.js';
import { appJwt, GitHub, GitHubError } from '../../../dist/runtime/github.js';

const sql = await readFile(new URL('../migrations/0001_runtime.sql', import.meta.url), 'utf8')
  + '\n' + await readFile(new URL('../migrations/0002_execution.sql', import.meta.url), 'utf8')
  + '\n' + await readFile(new URL('../migrations/0003_progress.sql', import.meta.url), 'utf8');
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../worker.ts', import.meta.url))], bundle: true, write: false,
  format: 'esm', platform: 'browser', target: 'es2022', external: ['cloudflare:workers', 'node:*'],
});
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const { privateKey: pkcs1 } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

async function fixture(t, overrides = {}) {
  const mf = new Miniflare(convertV4MiniflareOptions({ name: 'runtime-test', modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-04-01', compatibilityFlags: ['nodejs_compat'], d1Databases: { DB: 'test-db' }, queueProducers: { EVENTS: 'events' },
    bindings: { GITHUB_WEBHOOK_SECRET: 'test-secret', GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: privateKey, DEPLOYMENT_ID: 'test-deployment' },
    ...overrides,
  }));
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database('DB');
  // D1 exec's line-based parser requires individual statements for multiline DDL.
  for (const statement of sql.replace(/--[^\n]*/g, '').split(';').map(s => s.trim()).filter(Boolean)) await DB.prepare(statement).run();
  await DB.prepare('INSERT INTO repositories(repository_id, installation_id, owner, name) VALUES (1, 2, ?, ?)').bind('owner', 'repo').run();
  const instances = new Map();
  const env = { DB, GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: privateKey, GITHUB_WEBHOOK_SECRET: 'test-secret',
    EVENTS: { sent: [], async send(body) { this.sent.push(body); } },
    FACTORY_WORKFLOW: {
      async create({ id }) { if (instances.has(id)) throw new Error('exists'); instances.set(id, 'running'); return { id }; },
      async get(id) { return { async status() { if (!instances.has(id)) throw new Error('missing'); return { status: instances.get(id) }; } }; },
    },
  };
  return { mf, DB, env, instances };
}
function payload(action = 'labeled', extra = {}) {
  return { action, repository: { id: 1 }, installation: { id: 2 }, issue: { number: 7 }, label: { name: 'shrimp:ready' }, ...extra };
}
async function send(mf, body = payload(), id = crypto.randomUUID(), signature = true) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return mf.dispatchFetch('https://factory.test/webhooks/github', { method: 'POST', body: raw, headers: {
    'x-github-event': 'issues', 'x-github-delivery': id,
    'x-hub-signature-256': signature ? `sha256=${createHmac('sha256', 'test-secret').update(raw).digest('hex')}` : 'sha256=bad',
  } });
}
async function addDelivery(DB, id, issue = 7) {
  await DB.prepare('INSERT INTO deliveries(delivery_id, repository_id, issue_number, created_at) VALUES (?,1,?,?)').bind(id, issue, Date.now()).run();
  return { delivery_id: id, repository_id: 1, issue_number: issue, status: 'pending' };
}
function mockGitHub(t, options = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ path: url.pathname, search: url.search, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    const path = url.pathname;
    if (options.fail?.(url)) return new Response(null, { status: 503 });
    let value;
    if (path.endsWith('/access_tokens')) value = { token: 'ephemeral-test-token', expires_at: new Date(Date.now() + 3600_000).toISOString() };
    else if (path.endsWith('/contents/factory.yaml')) value = Object.hasOwn(options, 'file') ? options.file : { type: 'file', encoding: 'base64', content: btoa(options.config ?? DEFAULT_FACTORY_YAML), size: 200 };
    else if (path === '/repos/owner/repo') value = { id: options.repositoryId ?? 1, default_branch: 'release/main' };
    else if (path.endsWith('/comments')) value = init.method === 'POST' ? { id: 99 } : options.comments ?? [];
    else if (/\/issues\/\d+$/.test(path)) value = { state: options.state ?? 'open', labels: options.labels ?? [{ name: 'shrimp:ready' }] };
    else value = {};
    return Response.json(value);
  });
  return calls;
}

test('config defaults and strict versioned validation', () => {
  const config = parseConfig(DEFAULT_FACTORY_YAML);
  assert.equal(config.execution.maxRetries, 3);
  assert.equal(config.triggers.issues.label, 'shrimp:ready');
  for (const source of [
    DEFAULT_FACTORY_YAML.replace('version: 1', 'version: 2'),
    `${DEFAULT_FACTORY_YAML}unknown: true\n`,
    DEFAULT_FACTORY_YAML.replace('maxRetries: 3', 'maxRetries: 11'),
    DEFAULT_FACTORY_YAML.replace('maxConcurrentRuns: 1', 'maxConcurrentRuns: 0'),
    DEFAULT_FACTORY_YAML.replace('merge: manual', 'merge: automatic'),
    DEFAULT_FACTORY_YAML.replace('label: shrimp:ready', 'label: Shrimp:In-Progress'),
    'version: 1\nversion: 1\n',
    DEFAULT_FACTORY_YAML.replace('preset: issue-to-pr', 'preset: !custom issue-to-pr'),
    'x'.repeat(65537),
  ]) assert.throws(() => parseConfig(source));
});

test('native Worker health checks migration and reveals no secrets', async t => {
  const { mf, DB } = await fixture(t);
  const response = await mf.dispatchFetch('https://factory.test/health');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, service: 'shrimp-factory', schemaVersion: 2, deploymentId: 'test-deployment' });
  await DB.prepare('DELETE FROM runtime_schema WHERE version = 2').run();
  assert.equal((await mf.dispatchFetch('https://factory.test/health')).status, 503, 'Phase 2 schema alone is not execution-ready');
  await DB.prepare('DROP TABLE runtime_schema').run();
  assert.equal((await mf.dispatchFetch('https://factory.test/health')).status, 503);
});

test('native Worker authenticates raw bytes, registration and installation before durable send', async t => {
  const { mf, DB } = await fixture(t);
  assert.equal((await send(mf, payload(), 'bad-signature', false)).status, 401);
  assert.equal((await send(mf, payload('labeled', { installation: { id: 999 } }), 'wrong-installation')).status, 403);
  assert.equal((await send(mf, payload('labeled', { repository: { id: 999 } }), 'wrong-repository')).status, 403);
  assert.equal((await send(mf, '{invalid-json', 'bad-json')).status, 400);
  assert.equal((await send(mf, payload(), 'valid')).status, 202);
  assert.equal((await send(mf, payload(), 'valid')).status, 202);
  const rows = await DB.prepare('SELECT * FROM deliveries').all();
  assert.equal(rows.results.length, 1);
  assert.equal(rows.results[0].status, 'queued');
  assert.ok(rows.results[0].queued_at);
  assert.equal((await send(mf, payload('labeled', { issue: { number: 8 } }), 'valid')).status, 409);
  await DB.prepare('UPDATE repositories SET enabled=0').run();
  assert.equal((await send(mf, payload(), 'disabled')).status, 403);
});

test('lifecycle labels never enqueue recursive runs', async t => {
  const { mf, DB } = await fixture(t);
  for (const action of ['labeled', 'unlabeled']) for (const name of ['shrimp:in-progress', 'shrimp:done', 'shrimp:review', 'shrimp:failed', 'shrimp:blocked']) {
    const response = await send(mf, payload(action, { label: { name } }));
    assert.equal(response.status, 200);
  }
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM deliveries').first()).n, 0);
});

test('D1 admission is atomic, bounded, FIFO and isolated by repository', async t => {
  const { env, DB } = await fixture(t);
  const config = parseConfig(DEFAULT_FACTORY_YAML);
  const ids = [];
  for (let i = 0; i < 12; i++) ids.push(await createRun(env, await addDelivery(DB, `d-${i}`, i + 1), config));
  const results = await Promise.all(ids.map(id => admit(env, id)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM runs WHERE status='starting'").first()).n, 1);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM runs WHERE status='pending'").first()).n, 11);
  await DB.prepare("INSERT INTO repositories(repository_id,installation_id,owner,name) VALUES(2,3,'other','repo')").run();
  await DB.prepare("INSERT INTO deliveries(delivery_id,repository_id,issue_number,created_at) VALUES('other',2,1,0)").run();
  const other = await createRun(env, { delivery_id: 'other', repository_id: 2, issue_number: 1 }, config);
  assert.equal(await admit(env, other), true);
});

test('distinct deliveries coalesce one issue through completion; current default branch is used', async t => {
  const { env, DB, instances } = await fixture(t);
  const calls = mockGitHub(t);
  await addDelivery(DB, 'initial');
  await dispatch(env, 'initial');
  const id = await workflowId('initial');
  assert.equal(instances.size, 1);
  assert.ok(calls.some(call => call.search === '?ref=release%2Fmain'));
  for (const action of ['edited', 'labeled', 'unlabeled']) {
    const deliveryId = `during-${action}`;
    await addDelivery(DB, deliveryId);
    await dispatch(env, deliveryId);
  }
  await DB.prepare("UPDATE runs SET status='completed' WHERE run_id=?").bind(id).run();
  await addDelivery(DB, 'after-completion');
  await dispatch(env, 'after-completion');
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM runs').first()).n, 1);
  assert.equal(instances.size, 1);
  assert.ok(calls.filter(call => call.path.endsWith('/access_tokens')).every(call => call.body.repository_ids[0] === 1));
});

test('invalid config before eligibility does not permanently consume an issue run slot', async t => {
  const { env, DB, instances } = await fixture(t);
  mockGitHub(t, { labels: [], config: 'version: 999' });
  await addDelivery(DB, 'before-config-pushed');
  await dispatch(env, 'before-config-pushed');
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM runs').first()).n, 0);
  assert.equal((await DB.prepare('SELECT error FROM deliveries WHERE delivery_id=?').bind('before-config-pushed').first()).error, 'invalid_config');
  mockGitHub(t);
  await addDelivery(DB, 'after-config-pushed-and-labeled');
  await dispatch(env, 'after-config-pushed-and-labeled');
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM runs').first()).n, 1);
  assert.equal(instances.size, 1);
});

test('pending issues are invalidated when closed or ready is removed', async t => {
  const { env, DB } = await fixture(t);
  mockGitHub(t, { labels: [] });
  const id = await createRun(env, await addDelivery(DB, 'pending'), parseConfig(DEFAULT_FACTORY_YAML));
  await startRun(env, id);
  assert.equal((await DB.prepare('SELECT status FROM runs WHERE run_id=?').bind(id).first()).status, 'cancelled');
  assert.equal((await DB.prepare('SELECT attempt_count FROM runs WHERE run_id=?').bind(id).first()).attempt_count, 0);
});

test('workflow start timeout after successful creation is recovered by deterministic ID', async t => {
  const { env, DB, instances } = await fixture(t);
  mockGitHub(t);
  const id = await createRun(env, await addDelivery(DB, 'timeout'), parseConfig(DEFAULT_FACTORY_YAML));
  env.FACTORY_WORKFLOW.create = async ({ id }) => { instances.set(id, 'running'); throw new Error('timeout'); };
  await startRun(env, id);
  assert.equal((await DB.prepare('SELECT status FROM runs WHERE run_id=?').bind(id).first()).status, 'running');
  assert.equal(instances.size, 1);
});

test('scheduled recovery resends unsent deliveries and reconciles crashed workflows', async t => {
  const { env, DB, instances } = await fixture(t);
  await addDelivery(DB, 'unsent');
  const id = await createRun(env, await addDelivery(DB, 'crash', 8), parseConfig(DEFAULT_FACTORY_YAML));
  await admit(env, id);
  await DB.prepare("UPDATE runs SET status='running' WHERE run_id=?").bind(id).run();
  instances.set(id, 'terminated');
  mockGitHub(t);
  await recover(env);
  assert.ok(env.EVENTS.sent.some(event => event.deliveryId === 'unsent'));
  const result = await DB.prepare('SELECT * FROM runs WHERE run_id=?').bind(id).first();
  assert.equal(result.status, 'failed');
  assert.equal(result.cleanup_pending, 0);
  assert.ok(result.completed_at);
});

test('GitHub App JWT supports PKCS8 and GitHub-generated PKCS1 keys', async () => {
  for (const pem of [privateKey, pkcs1]) {
    const jwt = await appJwt('123', pem, 1700000000000);
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'));
    assert.equal(claims.iss, '123');
    assert.equal(claims.exp - claims.iat, 600);
  }
});

test('comment retry finds its marker on older pages and does not post again', async t => {
  let posts = 0;
  const github = new GitHub({ GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: privateKey }, { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' }, async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/access_tokens')) return Response.json({ token: 'short-lived', expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (init.method === 'POST') { posts++; return Response.json({}); }
    return Response.json(url.searchParams.get('page') === '1' ? Array.from({ length: 100 }, () => ({ body: 'old', user: { type: 'User' } })) : [{ body: '<!-- marker -->', user: { type: 'Bot' } }]);
  });
  await github.ensureComment(7, '<!-- marker -->', 'pickup');
  assert.equal(posts, 0);
});

test('permanent config file shape, encoding, size and UTF-8 errors block deliveries', async t => {
  const { env, DB } = await fixture(t);
  const valid = { type: 'file', encoding: 'base64', content: btoa(DEFAULT_FACTORY_YAML), size: 200 };
  const invalid = [
    null, [], { ...valid, type: 'dir' }, { ...valid, type: 'symlink' },
    { ...valid, encoding: 'none' }, { ...valid, size: 65537 },
    { ...valid, size: -1 }, { ...valid, size: undefined },
    { ...valid, content: 42 }, { ...valid, content: 'x'.repeat(100001) },
    { ...valid, content: 'not base64!' }, { ...valid, content: btoa('\xff') },
    { ...valid, size: 1, content: btoa('x'.repeat(65537)) },
  ];
  const options = { file: valid };
  mockGitHub(t, options);
  const github = new GitHub(env, { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' });
  for (const [index, file] of invalid.entries()) {
    options.file = file;
    await assert.rejects(github.config(), ConfigError, `invalid file case ${index}`);
    const item = await addDelivery(DB, `invalid-content-${index}`, index + 100);
    await dispatch(env, item.delivery_id);
    const result = await DB.prepare('SELECT status, error FROM deliveries WHERE delivery_id=?').bind(item.delivery_id).first();
    assert.deepEqual(result, { status: 'done', error: 'invalid_config' }, `delivery case ${index}`);
    assert.equal(await DB.prepare('SELECT status FROM runs WHERE delivery_id=?').bind(item.delivery_id).first(), null);
  }
});

test('config API and network failures remain retryable rather than blocking runs', async t => {
  const { env, DB } = await fixture(t);
  const options = { fail: url => url.pathname.endsWith('/contents/factory.yaml') };
  mockGitHub(t, options);
  for (const [index, predicate] of [
    error => error instanceof GitHubError && error.status === 503,
    error => error instanceof TypeError && !(error instanceof ConfigError),
  ].entries()) {
    if (index === 1) options.fail = url => {
      if (url.pathname.endsWith('/contents/factory.yaml')) throw new TypeError('network unavailable');
      return false;
    };
    const github = new GitHub(env, { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' });
    await assert.rejects(github.config(), predicate);
    const item = await addDelivery(DB, `retryable-content-${index}`, index + 100);
    await assert.rejects(dispatch(env, item.delivery_id), predicate);
    assert.equal((await DB.prepare('SELECT status FROM deliveries WHERE delivery_id=?').bind(item.delivery_id).first()).status, 'pending');
  }
  assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM runs').first()).n, 0);
});

async function seedRecoveryBacklog(DB, state, cleanup = 0) {
  // More than a scheduler batch, with a distinct repository for each failing run.
  await DB.prepare(`WITH RECURSIVE ids(id) AS (SELECT 100 UNION ALL SELECT id+1 FROM ids WHERE id<200)
    INSERT INTO repositories(repository_id,installation_id,owner,name)
    SELECT id,2,'failing-' || id,'repo' FROM ids`).run();
  await DB.prepare("INSERT INTO repositories(repository_id,installation_id,owner,name) VALUES(201,2,'owner','repo')").run();
  await DB.prepare(`INSERT INTO deliveries(delivery_id,repository_id,issue_number,status,created_at)
    SELECT 'backlog-' || repository_id,repository_id,1,'done',repository_id FROM repositories WHERE repository_id>=100`).run();
  await DB.prepare(`INSERT INTO runs(run_id,workflow_instance_id,delivery_id,repository_id,issue_number,status,config_json,created_at,updated_at,cleanup_pending)
    SELECT 'backlog-' || repository_id,'backlog-' || repository_id,delivery_id,repository_id,1,?,?,created_at,0,?
    FROM deliveries WHERE repository_id>=100`).bind(state, JSON.stringify(parseConfig(DEFAULT_FACTORY_YAML)), cleanup).run();
}

for (const phase of ['pending', 'starting', 'cleanup']) {
  test(`scheduled ${phase} attempts rotate past over 100 failing repositories`, async t => {
    const { env, DB, instances } = await fixture(t);
    const logs = [];
    t.mock.method(console, 'log', value => logs.push(JSON.parse(value)));
    await seedRecoveryBacklog(DB, phase === 'cleanup' ? 'failed' : phase, phase === 'cleanup' ? 1 : 0);
    mockGitHub(t, { repositoryId: 201, fail: url => url.pathname.startsWith('/repos/failing-') });
    const create = env.FACTORY_WORKFLOW.create;
    env.FACTORY_WORKFLOW.create = async options => {
      if (options.id !== 'backlog-201') throw new Error('workflow service unavailable');
      return create(options);
    };
    const healthy = () => DB.prepare('SELECT * FROM runs WHERE run_id=?').bind('backlog-201').first();
    await recover(env);
    if (phase === 'cleanup') assert.equal((await healthy()).cleanup_pending, 1);
    else assert.equal(instances.has('backlog-201'), false);
    await recover(env);
    if (phase === 'cleanup') assert.equal((await healthy()).cleanup_pending, 0);
    else {
      assert.equal((await healthy()).status, 'running');
      assert.equal(instances.has('backlog-201'), true);
    }
    assert.ok(logs.filter(entry => entry.event === `${phase === 'starting' ? 'workflow' : phase}_recovery_failed`).length >= 100);
    assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM runs WHERE repository_id<201 AND updated_at>0').first()).n, 101);
    assert.equal((await DB.prepare('SELECT COUNT(*) AS n FROM runs WHERE created_at!=repository_id').first()).n, 0);
  });
}

test('reconciliation attempt rotation never changes per-repository FIFO admission', async t => {
  const { env, DB } = await fixture(t);
  const config = parseConfig(DEFAULT_FACTORY_YAML);
  const older = await createRun(env, await addDelivery(DB, 'fifo-older', 10), config);
  const newer = await createRun(env, await addDelivery(DB, 'fifo-newer', 11), config);
  await DB.prepare('UPDATE runs SET created_at=1, updated_at=999999 WHERE run_id=?').bind(older).run();
  await DB.prepare('UPDATE runs SET created_at=2, updated_at=0 WHERE run_id=?').bind(newer).run();
  assert.equal(await admit(env, newer), false);
  assert.equal(await admit(env, older), true);
});
