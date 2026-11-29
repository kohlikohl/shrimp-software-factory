import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGitHubRemote, detectRepository } from '../dist/init/process.js';
import { deploymentState } from '../dist/init/state.js';
import { FileCredentialStore } from '../dist/storage.js';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { provision } from '../dist/init/cloudflare.js';
import { onboard } from '../dist/init/index.js';
import { configureWebhook, configureRepository, prepareGitHub, labels, defaultFactoryConfig } from '../dist/init/github.js';

for (const remote of ['git@github.com:owner/repo.git', 'https://github.com/owner/repo.git', 'ssh://git@github.com/owner/repo']) {
  test(`parse GitHub remote ${remote}`, () => assert.deepEqual(parseGitHubRemote(remote), { owner: 'owner', repo: 'repo', fullName: 'owner/repo' }));
}
test('reject non-GitHub, credentials, and malformed remotes', () => {
  for (const value of ['https://gitlab.com/owner/repo', 'https://token@github.com/owner/repo', 'git@github.com:owner/repo;evil', 'https://github.com/../repo']) assert.throws(() => parseGitHubRemote(value));
});
test('detect repository using git without cloud/network calls', async () => {
  const calls = [];
  const repo = await detectRepository('/checkout/nested', async (cmd, args, options) => {
    assert.equal(cmd, 'git'); calls.push({ args, cwd: options.cwd });
    return { stdout: args[0] === 'rev-parse' ? '/checkout\n' : 'git@github.com:a/b.git\n', stderr: '' };
  });
  assert.equal(repo.fullName, 'a/b'); assert.equal(repo.root, '/checkout');
  assert.deepEqual(calls, [
    { args: ['rev-parse', '--show-toplevel'], cwd: '/checkout/nested' },
    { args: ['remote', 'get-url', 'origin'], cwd: '/checkout' },
  ]);
});
test('deployment ID is secure, account-specific, stable under shared credential-store locking', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-init-state-'));
  const old = process.env.SHRIMP_CONFIG_DIR; process.env.SHRIMP_CONFIG_DIR = dir;
  try {
    const a = new FileCredentialStore(); const b = new FileCredentialStore();
    const ids = await Promise.all([deploymentState(a, 'account-a', 123), deploymentState(b, 'account-a', 123)]);
    assert.equal(ids[0].id, ids[1].id); assert.match(ids[0].id, /^shrimp-[a-f0-9]{24}$/);
    assert.notEqual((await deploymentState(a, 'account-b', 123)).id, ids[0].id);
    await assert.rejects(deploymentState(a, 'account-a', 456), /different GitHub App/);
    assert.equal((await stat(join(dir, 'auth.json'))).mode & 0o777, 0o600);
  } finally { if (old === undefined) delete process.env.SHRIMP_CONFIG_DIR; else process.env.SHRIMP_CONFIG_DIR = old; await rm(dir, { recursive: true, force: true }); }
});

const repository = { owner: 'owner', repo: 'repo', fullName: 'owner/repo' };
const credentials = { appId: 123, privateKey: 'PRIVATE-KEY-NEVER-ON-DISK', webhookSecret: 'WEBHOOK-SECRET-NEVER-ON-DISK', slug: 'shrimp-test' };
async function provisioningFixture(callback) {
  const assetsDir = await mkdtemp(join(tmpdir(), 'shrimp-init-assets-'));
  await mkdir(join(assetsDir, 'migrations'));
  await writeFile(join(assetsDir, 'migrations', '0001.sql'), 'SELECT 1;');
  await writeFile(join(assetsDir, 'worker.js'), 'export default {};');
  const records = {};
  let locked = false;
  const store = {
    get: async key => records[key],
    set: async record => { records[record.provider] = structuredClone(record); },
    remove: async key => { delete records[key]; },
    withLock: async (_key, operation) => {
      assert.equal(locked, false, 'no nested metadata locks'); locked = true;
      try { return await operation(); } finally { locked = false; }
    },
  };
  const state = await deploymentState(store, 'account-123', credentials.appId);
  const calls = []; const directories = new Set(); const configs = [];
  const cloud = { databases: [], queue: false, failAfterDatabaseCreate: false, failNextQueueCreate: false, healthId: state.id };
  const url = `https://${state.id}.account.workers.dev`;
  const options = {
    assets: pathToFileURL(`${assetsDir}/`),
    execute: async (command, args, options) => {
      assert.equal(locked, false, 'cloud commands must not run under credential-store lock');
      assert.equal(command, 'npx'); assert.deepEqual(args.slice(0, 2), ['--yes', 'wrangler@4.169.0']);
      assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, state.accountId);
      assert.equal(options.env.CI, 'true'); directories.add(options.cwd);
      for (const secret of [credentials.privateKey, credentials.webhookSecret]) assert.equal(JSON.stringify(args).includes(secret), false);
      for (const entry of await readdir(options.cwd, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const contents = await readFile(join(entry.parentPath ?? entry.path, entry.name), 'utf8');
        for (const secret of [credentials.privateKey, credentials.webhookSecret]) assert.equal(contents.includes(secret), false, 'no credential temp files');
      }
      const parts = args.slice(2); calls.push({ args: parts, input: options.input });
      const operation = parts.slice(0, 2).join(' ');
      if (operation === 'd1 list') return { stdout: JSON.stringify(cloud.databases), stderr: '' };
      if (operation === 'd1 create') {
        cloud.databases.push({ name: `${state.id}-db`, uuid: 'database-123' });
        if (cloud.failAfterDatabaseCreate) { cloud.failAfterDatabaseCreate = false; throw new Error('Connection lost after successful DB creation'); }
      } else if (operation === 'queues info') {
        if (!cloud.queue) throw new Error(`Queue "${state.id}-events" does not exist.`);
      } else if (operation === 'queues create') {
        if (cloud.failNextQueueCreate) { cloud.failNextQueueCreate = false; throw new Error('Temporary queue creation failure'); }
        cloud.queue = true;
      } else if (parts[0] === 'deploy') {
        configs.push(JSON.parse(await readFile(join(options.cwd, 'wrangler.json'), 'utf8')));
        assert.equal(await readFile(join(options.cwd, 'migrations', '0001.sql'), 'utf8'), 'SELECT 1;');
        return { stdout: `Deployed ${url}`, stderr: '' };
      } else if (operation !== 'd1 migrations' && operation !== 'd1 execute' && operation !== 'secret bulk') {
        assert.fail(`Unexpected command ${parts.join(' ')}`);
      }
      return { stdout: '', stderr: '' };
    },
    fetch: async (requested, options) => {
      assert.equal(locked, false); assert.equal(requested, `${url}/health`); assert.ok(options.signal);
      return new Response(JSON.stringify({ ok: true, deploymentId: cloud.healthId }), { status: 200 });
    },
  };
  const invoke = async () => provision(store, await deploymentState(store, state.accountId, credentials.appId), credentials, repository, 456, 789, options);
  try { await callback({ invoke, cloud, calls, configs, state, url, assetsDir, store, options }); }
  finally {
    for (const dir of directories) await assert.rejects(stat(dir), { code: 'ENOENT' });
    await rm(assetsDir, { recursive: true, force: true });
  }
}

test('provisioning resumes idempotently and uses private stdin secrets, packaged assets, cron and bindings', async () => {
  await provisioningFixture(async ({ invoke, cloud, calls, configs, state, url, assetsDir }) => {
    assert.equal(await invoke(), url); assert.equal(await invoke(), url);
    assert.equal(cloud.databases.length, 1);
    assert.equal(calls.filter(call => call.args.slice(0, 2).join(' ') === 'd1 create').length, 1);
    assert.equal(calls.filter(call => call.args.slice(0, 2).join(' ') === 'queues create').length, 1);
    for (const config of configs) {
      assert.equal(config.name, state.id); assert.equal(config.account_id, state.accountId);
      assert.equal(fileURLToPath(pathToFileURL(config.main)), join(assetsDir, 'worker.js'));
      assert.deepEqual(config.triggers, { crons: ['* * * * *'] });
      assert.deepEqual(config.vars, { DEPLOYMENT_ID: state.id });
      assert.equal(config.d1_databases[0].binding, 'DB'); assert.equal(config.d1_databases[0].database_id, 'database-123');
      assert.equal(config.queues.producers[0].binding, 'EVENTS'); assert.equal(config.queues.consumers[0].queue, `${state.id}-events`);
      assert.equal(config.workflows[0].binding, 'FACTORY_WORKFLOW'); assert.equal(config.workflows[0].class_name, 'FactoryWorkflow');
    }
    const uploads = calls.filter(call => call.args[0] === 'secret'); assert.equal(uploads.length, 2);
    for (const call of uploads) {
      assert.deepEqual(call.args, ['secret', 'bulk']);
      assert.deepEqual(JSON.parse(call.input), { GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: credentials.privateKey, GITHUB_WEBHOOK_SECRET: credentials.webhookSecret });
      assert.equal(call.input.includes('OPENAI'), false);
    }
    assert.ok(calls.filter(call => call.input).every(call => call.args[0] === 'secret'));
    const registration = calls.find(call => call.args[1] === 'execute').args;
    assert.ok(registration.includes('--remote')); assert.match(registration.at(-1), /repositories.*789, 456, 'owner', 'repo'/);
  });
});

test('provisioning recovers partial DB creation and queue creation failure without duplicating resources', async () => {
  await provisioningFixture(async ({ invoke, cloud, calls }) => {
    cloud.failAfterDatabaseCreate = true; cloud.failNextQueueCreate = true;
    await assert.rejects(invoke(), /Temporary queue creation failure/);
    await invoke();
    assert.equal(cloud.databases.length, 1);
    assert.equal(calls.filter(call => call.args[0] === 'd1' && call.args[1] === 'create').length, 1);
    assert.equal(cloud.queue, true);
  });
});

test('provisioning refuses a replaced database and incorrect health identity', async () => {
  await provisioningFixture(async ({ invoke, cloud }) => {
    await invoke(); cloud.databases[0].uuid = 'unrelated-db';
    await assert.rejects(invoke(), /Database identity/);
    cloud.databases[0].uuid = 'database-123'; cloud.healthId = 'other-deployment';
    await assert.rejects(invoke(), /health identity/);
  });
});

test('onboarding activation decline is resumable and a confirmed deployment skips activation on a second repo', async () => {
  await provisioningFixture(async ({ store, options, assetsDir, url }) => {
    await store.set({ provider: 'github', credentials });
    await store.set({ provider: 'cloudflare', config: { accountId: 'account-123' } });
    const cwd = join(assetsDir, 'checkout'); const secondRoot = join(assetsDir, 'second-checkout');
    await mkdir(cwd); await mkdir(secondRoot);
    let hookUrl = 'https://localhost.invalid/shrimp-webhook-disabled'; let confirmations = 0;
    const client = { request: async route => ({ data: route === 'GET /repos/{owner}/{repo}' ? { id: 789 } : {} }) };
    const app = {
      octokit: { request: async (route, parameters) => {
        if (route === 'GET /repos/{owner}/{repo}/installation') return { data: { id: 456, permissions: { issues: 'write', contents: 'read' } } };
        if (route === 'GET /app') return { data: { events: ['issues'] } };
        if (route === 'PATCH /app/hook/config') hookUrl = parameters.url;
        else assert.equal(route, 'GET /app/hook/config');
        return { data: { url: hookUrl } };
      } },
      getInstallationOctokit: async () => client,
    };
    const initOptions = { ...options, app, cwd, log: () => {}, confirmWebhook: async settings => {
      assert.equal(settings, 'https://github.com/settings/apps/shrimp-test');
      assert.equal(hookUrl, `${url}/webhooks/github`, 'activation is confirmed only after replacing the placeholder');
      confirmations++;
      throw new Error('Webhook activation declined');
    } };
    await assert.rejects(onboard(store, repository, initOptions), /activation declined/);
    await assert.rejects(stat(join(cwd, 'factory.yaml')), { code: 'ENOENT' });
    initOptions.confirmWebhook = async () => { confirmations++; };
    assert.equal((await onboard(store, repository, initOptions)).url, url);
    assert.equal(await readFile(join(cwd, 'factory.yaml'), 'utf8'), defaultFactoryConfig);
    const second = { owner: 'owner', repo: 'second', fullName: 'owner/second', root: secondRoot };
    await onboard(store, second, { ...initOptions, confirmWebhook: async () => assert.fail('confirmed deployment must skip activation') });
    assert.equal(confirmations, 2);
    assert.equal(await readFile(join(secondRoot, 'factory.yaml'), 'utf8'), defaultFactoryConfig);
  });
});

test('GitHub hook config refuses a foreign URL even when inactive and uses App JWT endpoints', async () => {
  const calls = [];
  const app = { octokit: { request: async (route, parameters) => { calls.push({ route, parameters }); return { data: { url: 'https://secret-user:secret-pass@foreign.example/hook?token=secret-token', active: false } }; } } };
  await assert.rejects(configureWebhook(app, credentials, 'https://ours.example/webhooks/github'), error => {
    assert.match(error.message, /Refusing to replace/);
    assert.doesNotMatch(error.message, /secret-user|secret-pass|secret-token/);
    return true;
  });
  assert.deepEqual(calls.map(call => call.route), ['GET /app/hook/config']);
  calls.length = 0;
  app.octokit.request = async (route, parameters) => { calls.push({ route, parameters }); return { data: { url: 'https://localhost.invalid/shrimp-webhook-disabled' } }; };
  await configureWebhook(app, credentials, 'https://ours.example/webhooks/github');
  assert.deepEqual(calls.map(call => call.route), ['GET /app/hook/config', 'PATCH /app/hook/config']);
  assert.equal(calls[1].parameters.secret, credentials.webhookSecret);
});

test('GitHub chooses repository-specific installation and provides manual missing event guidance', async () => {
  const calls = []; const client = { request: async route => { assert.equal(route, 'GET /repos/{owner}/{repo}'); return { data: { id: 789 } }; } };
  let events = ['issues'];
  let permissions = { issues: 'write', contents: 'read' };
  const app = {
    octokit: { request: async (route, parameters) => {
      calls.push({ route, parameters });
      return { data: route === 'GET /app' ? { events } : { id: 456, permissions } };
    } },
    getInstallationOctokit: async id => { assert.equal(id, 456); return client; },
  };
  const result = await prepareGitHub(app, credentials, repository);
  assert.equal(result.client, client); assert.equal(result.repositoryId, 789);
  assert.deepEqual(calls[0], { route: 'GET /repos/{owner}/{repo}/installation', parameters: { owner: 'owner', repo: 'repo' } });
  events = [];
  await assert.rejects(prepareGitHub(app, credentials, repository), error => {
    assert.match(error.message, /^GitHub App setup is incomplete for owner\/repo\./);
    assert.match(error.message, /Missing requirements:\n  • Issues event subscription\n\nTo fix:/);
    assert.match(error.message, /General settings:\n     https:\/\/github.com\/settings\/apps\/shrimp-test\n     Under Webhook, check Active and save changes/);
    assert.match(error.message, /GitHub hides event subscriptions when the webhook is inactive/);
    assert.ok(error.message.indexOf('check Active') < error.message.indexOf('Permissions & events'));
    assert.ok(error.message.indexOf('check Active') < error.message.indexOf('Subscribe to events, select Issues'));
    assert.match(error.message, new RegExp(`https://github.com/settings/apps/${credentials.slug}/permissions`));
    assert.match(error.message, /Issues → Read and write/);
    assert.match(error.message, /Contents → Read-only/);
    assert.match(error.message, /Subscribe to events, select Issues, then save changes/);
    assert.match(error.message, /Approve any updated installation permissions for owner\/repo/);
    assert.match(error.message, /Then retry:\n  shrimp init/);
    assert.match(error.message, /require manual changes in GitHub/);
    return true;
  });
  events = ['issues'];
  permissions = { issues: 'read' };
  await assert.rejects(prepareGitHub(app, credentials, repository), error => {
    const missing = error.message.split('Missing requirements:\n')[1].split('\n\n')[0];
    assert.equal(missing, '  • Issues: Read and write (installation permission)\n  • Contents: Read-only or higher (installation permission)');
    return true;
  });
  permissions = { issues: 'write', contents: 'write' };
  assert.equal((await prepareGitHub(app, credentials, repository)).repositoryId, 789);
});

test('GitHub creates only missing labels and exclusive-creates factory.yaml without overwriting user content', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'shrimp-init-repo-'));
  const existing = new Set([labels[0].name]); const created = [];
  const client = { request: async (route, parameters) => {
    if (route.startsWith('GET ')) {
      if (!existing.has(parameters.name)) throw Object.assign(new Error('Not found'), { status: 404 });
    } else {
      assert.equal(route, 'POST /repos/{owner}/{repo}/labels'); created.push(parameters.name); existing.add(parameters.name);
    }
    return { data: {} };
  } };
  try {
    await configureRepository(client, repository, cwd);
    assert.equal(await readFile(join(cwd, 'factory.yaml'), 'utf8'), defaultFactoryConfig);
    assert.deepEqual(created, labels.slice(1).map(label => label.name));
    await writeFile(join(cwd, 'factory.yaml'), '# custom user configuration\n');
    await configureRepository(client, repository, cwd);
    assert.equal(await readFile(join(cwd, 'factory.yaml'), 'utf8'), '# custom user configuration\n');
    assert.equal(created.length, labels.length - 1);
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
