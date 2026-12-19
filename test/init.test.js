import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseGitHubRemote, detectRepository } from '../dist/init/process.js';
import { deploymentState, getBrowserAdminToken } from '../dist/init/state.js';
import { FileCredentialStore } from '../dist/storage.js';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { provision, finalizeProvision } from '../dist/init/cloudflare.js';
import { onboard } from '../dist/init/index.js';
import { formatError } from '../dist/output.js';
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
    await assert.rejects(getBrowserAdminToken(a, ids[0]), /Run shrimp init first/);
    const tokens = await Promise.all([getBrowserAdminToken(a, ids[0], true), getBrowserAdminToken(b, ids[1], true)]);
    assert.equal(tokens[0], tokens[1]); assert.match(tokens[0], /^[a-f0-9]{64}$/);
    assert.equal(await getBrowserAdminToken(a, ids[0]), tokens[0]);
    assert.equal(JSON.stringify((await a.get('deployment:account-a')).config).includes(tokens[0]), false);
    const other = await deploymentState(a, 'account-b', 123);
    assert.notEqual(other.id, ids[0].id);
    assert.notEqual(await getBrowserAdminToken(a, other, true), tokens[0]);
    await assert.rejects(getBrowserAdminToken(a, { ...ids[0], id: other.id }, true), /binding changed/);
    await assert.rejects(getBrowserAdminToken(a, { ...ids[0], appId: 456 }), /binding changed/);
    const browserRecord = await a.get(`browser-admin:account-a:${ids[0].id}`);
    await a.set({ ...browserRecord, config: { ...browserRecord.config, deploymentId: other.id } });
    await assert.rejects(getBrowserAdminToken(a, ids[0], true), /credential binding/);
    await assert.rejects(deploymentState(a, 'account-a', 456), /different GitHub App/);
    const bootstrap = await deploymentState(a, 'account-bootstrap');
    assert.equal(bootstrap.appId, undefined);
    const bindings = await Promise.allSettled([deploymentState(a, 'account-bootstrap', 123), deploymentState(b, 'account-bootstrap', 456)]);
    assert.equal(bindings.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(bindings.filter(result => result.status === 'rejected').length, 1);
    assert.equal((await deploymentState(a, 'account-bootstrap')).id, bootstrap.id);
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
  const calls = []; const directories = new Set(); const configs = []; const logs = [];
  const cloud = { databases: [], buckets: [], queue: false, failAfterDatabaseCreate: false, failNextQueueCreate: false, healthId: state.id };
  const url = `https://${state.id}.account.workers.dev`;
  const options = {
    log: message => logs.push(message),
    assets: pathToFileURL(`${assetsDir}/`),
    execute: async (command, args, options) => {
      assert.equal(locked, false, 'cloud commands must not run under credential-store lock');
      assert.equal(command, 'npx'); assert.deepEqual(args.slice(0, 2), ['--yes', 'wrangler@4.169.0']);
      assert.equal(options.env.CLOUDFLARE_ACCOUNT_ID, state.accountId);
      assert.equal(options.env.CI, 'true'); directories.add(options.cwd);
      const browserToken = records[`browser-admin:${state.accountId}:${state.id}`]?.credentials?.token;
      const secrets = [credentials.privateKey, credentials.webhookSecret, ...(browserToken ? [browserToken] : [])];
      for (const secret of secrets) assert.equal(JSON.stringify(args).includes(secret), false);
      for (const entry of await readdir(options.cwd, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const contents = await readFile(join(entry.parentPath ?? entry.path, entry.name), 'utf8');
        for (const secret of secrets) assert.equal(contents.includes(secret), false, 'no credential temp files');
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
      } else if (operation === 'r2 bucket') {
        assert.equal(parts.includes('--json'), false);
        if (parts[2] === 'list') {
          if (cloud.bucketListError) throw cloud.bucketListError;
          return { stdout: cloud.buckets.map(name => `name:          ${name}\ncreation_date: 2026-04-01`).join('\n\n'), stderr: '' };
        }
        if (parts[2] === 'create') {
          if (cloud.bucketCreateError) {
            if (cloud.bucketRace) cloud.buckets.push(parts[3]);
            if (cloud.bucketRecheckError) cloud.bucketListError = cloud.bucketRecheckError;
            throw cloud.bucketCreateError;
          }
          cloud.buckets.push(parts[3]);
        } else if (parts[2] === 'lifecycle') {
          assert.deepEqual(parts.slice(2, 6), ['lifecycle', 'set', `${state.id}-artifacts`, '--file']);
          assert.equal(parts[7], '--force');
          assert.deepEqual(JSON.parse(await readFile(parts[6], 'utf8')), { rules: [{ id: 'browser-artifacts-expiry', enabled: true, conditions: { prefix: 'browser/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 604800 } } }] });
        } else assert.fail(`Unexpected R2 command ${parts.join(' ')}`);
      } else if (parts[0] === 'deploy') {
        if (cloud.deployError) throw cloud.deployError;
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
  const invoke = async () => {
    const current = await deploymentState(store, state.accountId, credentials.appId);
    const result = await provision(store, current, options);
    await finalizeProvision(store, current, credentials, repository, 456, 789, options);
    return result;
  };
  try { await callback({ invoke, cloud, calls, configs, state, url, assetsDir, store, options, logs }); }
  finally {
    for (const dir of directories) await assert.rejects(stat(dir), { code: 'ENOENT' });
    await rm(assetsDir, { recursive: true, force: true });
  }
}

test('provisioning reports stages and streams only deployment output, without exposing credentials', async () => {
  await provisioningFixture(async ({ invoke, options, logs, cloud }) => {
    cloud.queue = true;
    const execute = options.execute;
    options.execute = async (command, args, commandOptions) => {
      if (args[2] === 'deploy') {
        assert.equal(typeof commandOptions.onOutput, 'function');
        commandOptions.onOutput('stdout', '#1 building Sand');
        commandOptions.onOutput('stdout', 'box image\n');
        commandOptions.onOutput('stderr', '\u001b[32mPushing image\u001b[0m\r');
        commandOptions.onOutput('stdout', 'Image pushed'); // no final newline
      } else assert.equal(commandOptions.onOutput, undefined, 'non-deployment output must stay captured');
      return execute(command, args, commandOptions);
    };
    await invoke();
    for (const stage of ['Checking saved deployment binding', 'Checking Cloudflare D1 databases', 'Checking Cloudflare Queue', 'Applying D1 migrations', 'Deploying Worker, Workflow and Sandbox image', 'Checking deployed Worker health', 'Uploading runtime secrets (output hidden)', 'Registering repository in D1']) {
      assert.ok(logs.some(line => line.startsWith(`→ ${stage}`)), stage);
      assert.ok(logs.some(line => line.startsWith(`✓ ${stage}`)), stage);
    }
    assert.ok(logs.includes('  #1 building Sandbox image'));
    assert.ok(logs.includes('  Pushing image'));
    assert.ok(logs.includes('  Image pushed'));
    assert.ok(!logs.join('\n').includes('\u001b'));
    assert.ok(!logs.join('\n').includes(credentials.privateKey));
    assert.ok(!logs.join('\n').includes(credentials.webhookSecret));
  });
});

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
      assert.deepEqual(config.browser, { binding: 'BROWSER' });
      assert.deepEqual(config.r2_buckets, [{ binding: 'ARTIFACTS', bucket_name: `${state.id}-artifacts` }]);
      assert.equal(config.d1_databases[0].binding, 'DB'); assert.equal(config.d1_databases[0].database_id, 'database-123');
      assert.equal(config.queues.producers[0].binding, 'EVENTS'); assert.equal(config.queues.consumers[0].queue, `${state.id}-events`);
      assert.equal(config.workflows[0].binding, 'FACTORY_WORKFLOW'); assert.equal(config.workflows[0].class_name, 'FactoryWorkflow');
    }
    assert.deepEqual(cloud.buckets, [`${state.id}-artifacts`]);
    assert.equal(calls.filter(call => call.args.slice(0, 3).join(' ') === 'r2 bucket create').length, 1);
    const browserUploads = calls.filter(call => call.input && JSON.parse(call.input).BROWSER_ADMIN_TOKEN);
    assert.equal(browserUploads.length, 2);
    assert.equal(browserUploads[0].input, browserUploads[1].input);
    assert.match(JSON.parse(browserUploads[0].input).BROWSER_ADMIN_TOKEN, /^[a-f0-9]{64}$/);
    const uploads = calls.filter(call => call.args[0] === 'secret' && !JSON.parse(call.input).BROWSER_ADMIN_TOKEN); assert.equal(uploads.length, 2);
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

test('R2 creation races resume, unrelated failures propagate, and no public access is enabled', async () => {
  await provisioningFixture(async ({ invoke, cloud, calls }) => {
    cloud.bucketCreateError = new Error('Connection lost after R2 create'); cloud.bucketRace = true;
    await invoke(); await invoke();
    assert.equal(cloud.buckets.length, 1);
    assert.equal(calls.filter(call => call.args.slice(0, 3).join(' ') === 'r2 bucket create').length, 1);
    assert.equal(calls.some(call => call.args.some(arg => /public|domain/.test(arg))), false);
  });
  for (const recheckFails of [false, true]) await provisioningFixture(async ({ invoke, cloud, calls, logs }) => {
    const failure = new Error('R2 permission denied'); cloud.bucketCreateError = failure;
    if (recheckFails) cloud.bucketRecheckError = new Error('List temporarily unavailable');
    await assert.rejects(invoke(), error => error === failure);
    assert.equal(calls.some(call => call.args[0] === 'deploy' || call.args[0] === 'secret'), false);
    assert.equal(logs.join('\n').includes(credentials.privateKey), false);
  });
  await provisioningFixture(async ({ invoke, cloud }) => {
    const failure = new Error('R2 authentication failed'); cloud.bucketListError = failure;
    await assert.rejects(invoke(), error => error === failure);
  });
});

test('R2 billing prerequisite is actionable and does not purchase or expose credentials', async () => {
  await provisioningFixture(async ({ invoke, cloud, calls }) => {
    cloud.bucketCreateError = new Error('Please enable R2 through account billing [code: 10042]');
    await assert.rejects(invoke(), /Enabling R2 may require account billing setup outside Shrimp/);
    assert.equal(calls.some(call => call.args[0] === 'secret' || call.args[0] === 'deploy'), false);
    delete cloud.bucketCreateError;
    await invoke();
  });
});

test('browser admin secret upload follows deployment, remains stable after failure, and hides provider output', async () => {
  await provisioningFixture(async ({ invoke, options, calls, store, state, logs }) => {
    const execute = options.execute; let firstToken;
    options.execute = async (command, args, commandOptions) => {
      const token = commandOptions.input && JSON.parse(commandOptions.input).BROWSER_ADMIN_TOKEN;
      if (token) {
        assert.equal(commandOptions.onOutput, undefined);
        assert.ok(calls.some(call => call.args[0] === 'deploy'));
        firstToken = token;
        throw new Error(`Provider accidentally echoed ${token}`);
      }
      return execute(command, args, commandOptions);
    };
    await assert.rejects(invoke(), error => {
      assert.match(error.message, /Could not upload browser administration credentials/);
      assert.equal(JSON.stringify(error, Object.getOwnPropertyNames(error)).includes(firstToken), false);
      return true;
    });
    assert.equal(await getBrowserAdminToken(store, await deploymentState(store, state.accountId)), firstToken);
    options.execute = execute;
    await invoke();
    const uploads = calls.filter(call => call.input && JSON.parse(call.input).BROWSER_ADMIN_TOKEN);
    assert.equal(JSON.parse(uploads[0].input).BROWSER_ADMIN_TOKEN, firstToken);
    assert.equal(logs.join('\n').includes(firstToken), false);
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

test('missing workers.dev registration explains onboarding and provisioning resumes without duplicate resources', async () => {
  await provisioningFixture(async ({ invoke, cloud, calls, url }) => {
    const failure = new Error('npx deploy failed: You need to register a workers.dev subdomain before publishing to workers.dev');
    cloud.deployError = failure;
    await assert.rejects(invoke(), error => {
      assert.match(error.message, /https:\/\/dash\.cloudflare\.com\/account-123\/workers\/onboarding/);
      assert.match(error.message, /Register a workers\.dev subdomain/);
      assert.match(error.message, /Then retry:\n  shrimp init/);
      assert.equal(error.cause, failure);
      return true;
    });
    assert.equal(calls.some(call => call.args[0] === 'secret'), false);
    delete cloud.deployError;
    assert.equal(await invoke(), url);
    assert.equal(cloud.databases.length, 1);
    assert.equal(calls.filter(call => call.args.slice(0, 2).join(' ') === 'queues create').length, 1);
  });
});

test('Workers Paid requirement explains the billing blocker and preserves resumable provisioning', async () => {
  await provisioningFixture(async ({ invoke, cloud, logs }) => {
    const failure = new Error('You must be on a paid plan to use Containers.');
    cloud.deployError = failure;
    await assert.rejects(invoke(), error => {
      assert.match(error.message, /Workers Paid plan \(\$5\/month/);
      assert.match(error.message, /separate from a website/);
      assert.match(error.message, /Then retry:\n  shrimp init/);
      assert.equal(error.cause, failure);
      return true;
    });
    assert.ok(logs.some(line => line.startsWith('✗ Deploying Worker')));
    delete cloud.deployError;
    await invoke();
    assert.equal(cloud.databases.length, 1);
  });
});

test('Wrangler Containers endpoint error without API body becomes an actionable CLI error', async () => {
  await provisioningFixture(async ({ invoke, cloud, state, calls }) => {
    const failure = new Error(`✘ [ERROR] A request to the Cloudflare API (/accounts/${state.accountId}/containers/me) failed.`);
    cloud.deployError = failure;
    await assert.rejects(invoke(), error => {
      assert.match(error.message, /^Cloudflare Containers access check failed\./);
      assert.match(error.message, /Workers Paid plan \(\$5\/month/);
      assert.ok(error.message.includes(`https://dash.cloudflare.com/${state.accountId}/workers/plans`));
      assert.match(error.message, /If Workers Paid is already active/);
      assert.match(error.message, /shrimp auth login cloudflare/);
      assert.equal(error.cause, failure);
      const rendered = formatError(error.message);
      assert.match(rendered, /Unable to continue/);
      assert.match(rendered, /What needs attention/);
      assert.match(rendered, /How to fix/);
      assert.match(rendered, /Resume setup/);
      assert.match(rendered, /shrimp init/);
      return true;
    });
    assert.ok(!calls.some(call => call.args[0] === 'secret'), 'failed deployment must not continue to upload credentials');
  });
});

test('unrelated deployment errors are preserved', async () => {
  await provisioningFixture(async ({ invoke, cloud }) => {
    const failure = new Error('Cloudflare authentication failed');
    cloud.deployError = failure;
    await assert.rejects(invoke(), error => error === failure);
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
        if (route === 'GET /repos/{owner}/{repo}/installation') return { data: { id: 456, permissions: { issues: 'write', contents: 'write', pull_requests: 'write' } } };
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

test('infrastructure deploys and passes health before App creation; bootstrap and converted App resume safely', async () => {
  await provisioningFixture(async ({ store, options, state, url, assetsDir, calls }) => {
    const { appId, ...bootstrap } = state;
    await store.set({ provider: `deployment:${state.accountId}`, config: bootstrap });
    await store.set({ provider: 'cloudflare', config: { accountId: state.accountId } });
    const cwd = join(assetsDir, 'phase-checkout'); await mkdir(cwd);
    const order = []; let interrupt = true;
    const target = `${url}/webhooks/github`;
    const app = {
      octokit: { request: async route => {
        order.push(route);
        assert.equal(calls.some(call => call.args[0] === 'deploy'), true);
        if (route === 'GET /app/hook/config') return { data: { url: target } };
        if (route === 'GET /app') return { data: { events: ['issues'] } };
        if (route === 'GET /repos/{owner}/{repo}/installation') return { data: { id: 456, permissions: { issues: 'write', contents: 'write', pull_requests: 'write' } } };
        assert.fail(`Unexpected App call: ${route}`);
      } },
      getInstallationOctokit: async () => ({ request: async route => {
        order.push(route);
        return { data: route === 'GET /repos/{owner}/{repo}' ? { id: 789 } : {} };
      } }),
    };
    const initOptions = { ...options, app, cwd, log: () => {},
      fetch: async (...args) => { order.push('health'); return options.fetch(...args); },
      execute: async (...args) => { const parts = args[1].slice(2); if (parts[0] === 'deploy' || parts[0] === 'secret' || parts[1] === 'execute') order.push(parts.slice(0, 2).join(' ')); return options.execute(...args); },
      authenticateGitHub: async endpoint => {
        order.push('authenticate'); assert.equal(endpoint, target);
        assert.ok(order.indexOf('health') < order.indexOf('authenticate'));
        assert.equal(calls.some(call => call.args[0] === 'secret' && JSON.parse(call.input).GITHUB_APP_ID), false);
        assert.equal((await deploymentState(store, state.accountId)).appId, undefined);
        if (interrupt) throw new Error('Before conversion');
        await store.set({ provider: 'github', credentials: { ...credentials, manifestWebhookUrl: endpoint } });
        throw new Error('After conversion');
      },
      confirmWebhook: async () => assert.fail('manifest-created App needs no manual activation'),
    };
    await assert.rejects(onboard(store, repository, initOptions), /Before conversion/);
    const saved = await deploymentState(store, state.accountId);
    assert.equal(saved.url, url); assert.equal(saved.databaseId, 'database-123'); assert.equal(saved.appId, undefined);
    interrupt = false; order.length = 0;
    await assert.rejects(onboard(store, repository, initOptions), /After conversion/);
    assert.equal((await deploymentState(store, state.accountId)).appId, undefined);
    order.length = 0;
    const resumed = { ...initOptions, authenticateGitHub: async () => { order.push('authenticate'); } };
    await onboard(store, repository, resumed);
    assert.equal((await deploymentState(store, state.accountId)).appId, credentials.appId);
    assert.ok(order.indexOf('health') < order.indexOf('authenticate'));
    assert.ok(order.indexOf('authenticate') < order.indexOf('GET /repos/{owner}/{repo}/installation'));
    assert.ok(order.indexOf('GET /repos/{owner}/{repo}') < order.lastIndexOf('secret bulk'));
    assert.ok(order.lastIndexOf('secret bulk') < order.indexOf('d1 execute'));
    assert.ok(order.indexOf('d1 execute') < order.indexOf('GET /repos/{owner}/{repo}/labels/{name}'));
    await onboard(store, repository, resumed);
    assert.equal(order.includes('PATCH /app/hook/config'), false);
  });
});

test('App binding is locked, bind-once and preserves bootstrap and legacy deployment metadata', async () => {
  await provisioningFixture(async ({ store, state, url }) => {
    const { appId, ...bootstrap } = state;
    await store.set({ provider: `deployment:${state.accountId}`, config: { ...bootstrap, databaseId: 'db', url, webhookConfirmedUrl: `${url}/webhooks/github` } });
    const bound = await deploymentState(store, state.accountId, 123);
    assert.equal(bound.id, state.id); assert.equal(bound.databaseId, 'db'); assert.equal(bound.url, url);
    assert.equal(bound.webhookConfirmedUrl, `${url}/webhooks/github`);
    await assert.rejects(deploymentState(store, state.accountId, 456), /different GitHub App/);
    assert.deepEqual(await deploymentState(store, state.accountId), bound);
    assert.deepEqual(await deploymentState(store, state.accountId, 123), bound);
  });
});

test('binding mismatch and foreign hook refuse redeployment and secret replacement', async () => {
  await provisioningFixture(async ({ store, options, state, calls }) => {
    await store.set({ provider: 'cloudflare', config: { accountId: state.accountId } });
    await store.set({ provider: 'github', credentials: { ...credentials, appId: 999 } });
    await assert.rejects(onboard(store, repository, { ...options, log: () => {} }), /different GitHub App/);
    assert.equal(calls.length, 0);
    await assert.rejects(finalizeProvision(store, state, { ...credentials, appId: 999 }, repository, 456, 789, options), /different GitHub App/);
    assert.equal(calls.length, 0);
    await store.set({ provider: 'github', credentials });
    const app = { octokit: { request: async () => ({ data: { url: 'https://foreign.example/hook' } }) } };
    await assert.rejects(onboard(store, repository, { ...options, app, log: () => {} }), /Refusing to replace/);
    assert.equal(calls.length, 0);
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

test('manifest provenance skips PATCH only when the actual hook still matches', async () => {
  const target = 'https://ours.example/webhooks/github';
  let actual = target; const calls = [];
  const app = { octokit: { request: async route => { calls.push(route); return { data: { url: actual } }; } } };
  const created = { ...credentials, manifestWebhookUrl: target };
  assert.equal(await configureWebhook(app, created, target), true);
  assert.deepEqual(calls, ['GET /app/hook/config']);
  calls.length = 0; actual = 'https://localhost.invalid/shrimp-webhook-disabled';
  assert.notEqual(await configureWebhook(app, created, target), true);
  assert.deepEqual(calls, ['GET /app/hook/config', 'PATCH /app/hook/config']);
  calls.length = 0; actual = target;
  assert.notEqual(await configureWebhook(app, credentials, target), true);
  assert.deepEqual(calls, ['GET /app/hook/config', 'PATCH /app/hook/config']);
});

test('GitHub chooses repository-specific installation and provides manual missing event guidance', async () => {
  const calls = []; const client = { request: async route => { assert.equal(route, 'GET /repos/{owner}/{repo}'); return { data: { id: 789 } }; } };
  let events = ['issues'];
  let permissions = { issues: 'write', contents: 'write', pull_requests: 'write' };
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
    assert.match(error.message, /Contents → Read and write/);
    assert.match(error.message, /Pull requests → Read and write/);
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
    assert.equal(missing, '  • Issues: Read and write (installation permission)\n  • Contents: Read and write (installation permission)\n  • Pull requests: Read and write (installation permission)');
    return true;
  });
  permissions = { issues: 'write', contents: 'write', pull_requests: 'write' };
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
