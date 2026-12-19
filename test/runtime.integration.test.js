import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { wranglerConfig } from '../dist/init/cloudflare.js';
import { DEFAULT_FACTORY_YAML, parseConfig } from '../dist/runtime/config.js';
import { admit, createRun } from '../dist/runtime/store.js';

// Real workerd, Queue binding, D1 SQL, and the production Wrangler bundle.
// No live Cloudflare account or GitHub network requests are used.
test('production Worker bundle validates signed intake and D1 atomically admits runs in local workerd', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-workerd-test-'));
  let mf;
  try {
    const id = 'shrimp-000000000000000000000000';
    const config = wranglerConfig({ id, accountId: '0'.repeat(32), appId: 1, databaseId: '00000000-0000-0000-0000-000000000000' });
    // Exercise the production Worker bundle without requiring a local Docker daemon.
    // The agent image has separate sandbox/build coverage; this test provisions no container.
    config.containers = [];
    await writeFile(join(dir, 'wrangler.json'), JSON.stringify(config));
    execFileSync(process.execPath, [resolve('node_modules/wrangler/bin/wrangler.js'), 'deploy', '--dry-run', '--config', join(dir, 'wrangler.json'), '--outdir', join(dir, 'bundle')], {
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: 'pipe', timeout: 30000,
    });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const comments = [];
    const progressWrites = [];
    const labelCalls = [];
    const githubCalls = [];
    let loseFirstCommentResponse = true;
    let runtimeYaml = DEFAULT_FACTORY_YAML;
    const runtimeOptions = {
      modules: true, script: await readFile(join(dir, 'bundle', 'worker.js'), 'utf8'), compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
      bindings: { GITHUB_WEBHOOK_SECRET: 'test-secret', GITHUB_APP_ID: '1', GITHUB_PRIVATE_KEY: privateKey, DEPLOYMENT_ID: id },
      outboundService: async request => {
        const url = new URL(request.url);
        githubCalls.push(`${request.method} ${url.pathname}`);
        assert.equal(url.origin, 'https://api.github.com');
        if (url.pathname.endsWith('/access_tokens')) return Response.json({ token: 'ephemeral-test-token', expires_at: new Date(Date.now() + 3600000).toISOString() });
        if (url.pathname === '/repos/owner/repo') return Response.json({ id: 1, default_branch: 'main' });
        if (url.pathname === '/repos/owner/repo/commits/main') return Response.json({ sha: 'a'.repeat(40) });
        if (url.pathname.endsWith('/contents/factory.yaml')) return Response.json({ type: 'file', encoding: 'base64', content: Buffer.from(runtimeYaml).toString('base64'), size: Buffer.byteLength(runtimeYaml) });
        if (url.pathname.endsWith('/pulls')) return Response.json([]);
        if (url.pathname.includes('/git/')) return new Response(null, { status: 503 });
        if (/\/issues\/comments\/\d+$/.test(url.pathname)) {
          assert.equal(request.method, 'PATCH');
          const comment = comments.find(comment => comment.id === Number(url.pathname.split('/').at(-1)));
          assert.ok(comment);
          Object.assign(comment, await request.json());
          progressWrites.push({ ...comment });
          return Response.json(comment);
        }
        if (url.pathname.endsWith('/comments')) {
          if (request.method === 'POST') {
            const comment = await request.json();
            comments.push({ ...comment, id: comments.length + 1, user: { type: 'Bot' } });
            progressWrites.push({ ...comments.at(-1) });
            // GitHub persisted the comment, but the response was lost/failed.
            if (loseFirstCommentResponse) { loseFirstCommentResponse = false; return new Response(null, { status: 503 }); }
            return Response.json({ id: comments.length });
          }
          return Response.json(comments);
        }
        if (url.pathname.includes('/labels')) {
          const body = request.method === 'POST' ? await request.json() : undefined;
          labelCalls.push({ path: url.pathname, method: request.method, body });
          if (url.pathname.includes('/issues/4/') && body?.labels?.includes('shrimp:in-progress')) return new Response(null, { status: 403 });
          return Response.json([]);
        }
        if (/\/issues\/\d+$/.test(url.pathname)) return Response.json({ state: 'open', labels: [{ name: 'shrimp:ready' }] });
        throw new Error(`Unexpected mocked GitHub endpoint ${url.pathname}`);
      },
      d1Databases: ['DB'], queueProducers: { EVENTS: 'events' },
      workflows: { FACTORY_WORKFLOW: { name: 'factory', className: 'FactoryWorkflow' } },
    };
    // Bootstrap must be healthy before an App exists, while intake remains closed.
    mf = new Miniflare(convertV4MiniflareOptions({ ...runtimeOptions, bindings: { DEPLOYMENT_ID: id } }));
    let db = await mf.getD1Database('DB');
    const sql = (await Promise.all(['0001_runtime.sql', '0002_execution.sql', '0003_progress.sql', '0004_browser.sql'].map(name => readFile(`src/runtime/migrations/${name}`, 'utf8')))).join('\n').replace(/--[^\n]*/g, '');
    await db.batch(sql.split(';').map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
    const health = await (await mf.dispatchFetch('https://shrimp.test/health')).json();
    assert.equal(health.ok, true);
    assert.equal(health.deploymentId, id);
    assert.equal((await mf.dispatchFetch('https://shrimp.test/__shrimp/browser/smoke', { method: 'POST' })).status, 401);
    assert.equal((await mf.dispatchFetch('https://shrimp.test/__shrimp/browser/artifacts/00000000-0000-0000-0000-000000000000/screenshot.png')).status, 401);
    const bootstrapResponse = await mf.dispatchFetch('https://shrimp.test/webhooks/github', {
      method: 'POST', body: '{}', headers: {
        'x-github-event': 'ping',
        'x-hub-signature-256': `sha256=${createHmac('sha256', 'test-secret').update('{}').digest('hex')}`,
      },
    });
    assert.equal(bootstrapResponse.status, 401);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM deliveries').first()).n, 0);
    assert.equal(githubCalls.length, 0, 'bootstrap must not need GitHub API credentials');
    await mf.setOptions(convertV4MiniflareOptions(runtimeOptions));
    db = await mf.getD1Database('DB');
    await db.prepare("INSERT INTO repositories(repository_id, installation_id, owner, name) VALUES (1, 2, 'owner', 'repo')").run();
    const body = JSON.stringify({ action: 'labeled', installation: { id: 2 }, repository: { id: 1 }, issue: { number: 3 }, label: { name: 'shrimp:ready' } });
    const headers = {
      'x-github-event': 'issues', 'x-github-delivery': 'real-workerd-delivery',
      'x-hub-signature-256': `sha256=${createHmac('sha256', 'test-secret').update(body).digest('hex')}`,
    };
    assert.equal((await mf.dispatchFetch('https://shrimp.test/webhooks/github', { method: 'POST', headers, body })).status, 202);
    assert.equal((await mf.dispatchFetch('https://shrimp.test/webhooks/github', { method: 'POST', headers, body })).status, 202);
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM deliveries').first()).n, 1);
    assert.equal((await db.prepare('SELECT status FROM deliveries').first()).status, 'queued');
    assert.equal((await mf.dispatchFetch('https://shrimp.test/webhooks/github', { method: 'POST', body })).status, 401);
    const unregistered = body.replace('"id":1', '"id":99');
    assert.equal((await mf.dispatchFetch('https://shrimp.test/webhooks/github', {
      method: 'POST', body: unregistered,
      headers: { ...headers, 'x-hub-signature-256': `sha256=${createHmac('sha256', 'test-secret').update(unregistered).digest('hex')}` },
    })).status, 403);
    const configValue = parseConfig(DEFAULT_FACTORY_YAML.replace('maxRetries: 3', 'maxRetries: 0'));
    const env = { DB: db };
    const first = await createRun(env, { delivery_id: 'real-workerd-delivery', repository_id: 1, issue_number: 3 }, configValue);
    await db.prepare("INSERT INTO deliveries(delivery_id,repository_id,issue_number,event_type,created_at) VALUES ('second-delivery',1,4,'issues',?)").bind(Date.now()).run();
    const second = await createRun(env, { delivery_id: 'second-delivery', repository_id: 1, issue_number: 4 }, configValue);
    const admitted = await Promise.all([admit(env, first), admit(env, second)]);
    assert.equal(admitted.filter(Boolean).length, 1);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status='pending'").first()).n, 1);
    // Execute the actual Cloudflare Workflow class, not a mocked step implementation.
    const admittedId = admitted[0] ? first : second;
    const bindings = await mf.getBindings();
    const instance = await bindings.FACTORY_WORKFLOW.create({ id: admittedId, params: { runId: admittedId } });
    let workflowStatus;
    for (let attempt = 0; attempt < 100; attempt++) {
      workflowStatus = await instance.status();
      if (['complete', 'errored', 'terminated'].includes(workflowStatus.status)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    // A real Workflow cannot succeed without a provisioned credential broker/sandbox.
    // The focused lifecycle tests cover PR success at the execution boundary instead.
    assert.equal(workflowStatus.status, 'errored', JSON.stringify({ workflowStatus, githubCalls, runs: await db.prepare('SELECT run_id,status,error FROM runs').all() }));
    const unprovisioned = await db.prepare('SELECT status,error,pr_url,cleanup_pending FROM runs WHERE run_id = ?').bind(admittedId).first();
    assert.deepEqual(unprovisioned, { status: 'failed', error: 'execution_failed', pr_url: null, cleanup_pending: 0 });
    assert.equal(comments.length, 1, 'all issue fallback progress edits one comment');
    assert.equal(comments.filter(comment => comment.body.includes('Shrimp has picked up')).length, 0);
    assert.ok(progressWrites.some(comment => comment.body.includes('Inspect repository guidance')));
    assert.ok(progressWrites.some(comment => comment.body.includes('Draft pull request unavailable')));
    assert.ok(progressWrites.length > comments.length);
    assert.ok(progressWrites.every(comment => comment.body.includes(`<!-- shrimp-factory:progress:${admittedId} -->`)));
    assert.match(comments.at(-1).body, /Workflow failed/);
    const reporting = await db.prepare('SELECT state_json FROM run_progress WHERE run_id = ?').bind(admittedId).first();
    assert.equal(JSON.parse(reporting.state_json).activity, 'failed');
    // Real D1 verifies the terminal-recovery selection and lease SQL, not just
    // the in-memory reporter fixtures. No provider/network request is needed.
    const { recoverProgress } = await import('../dist/runtime/progress-recovery.js');
    const { GitHub } = await import('../dist/runtime/github.js');
    const recoveredBodies = [];
    t.mock.method(GitHub.prototype, 'upsertProgressComment', async (_number, _marker, body) => {
      recoveredBodies.push(body); return 99;
    });
    const pending = JSON.parse(reporting.state_json);
    pending.delivered = '';
    await db.prepare('UPDATE run_progress SET state_json = ? WHERE run_id = ?').bind(JSON.stringify(pending), admittedId).run();
    await recoverProgress({ DB: db });
    assert.equal(recoveredBodies.length, 1);
    assert.match(recoveredBodies[0], /Workflow failed/);
    await recoverProgress({ DB: db });
    assert.equal(recoveredBodies.length, 1); // Delivered terminal states are not selected again.
    const terminalState = await db.prepare('SELECT state_json FROM run_progress WHERE run_id = ?').bind(admittedId).first();
    const paused = { ...JSON.parse(terminalState.state_json), activity: 'validation', lastPostedAt: 0, lastAttemptAt: 0 };
    delete paused.finishedAt;
    await db.prepare("UPDATE runs SET status = 'running' WHERE run_id = ?").bind(admittedId).run();
    await db.prepare('UPDATE run_progress SET state_json = ? WHERE run_id = ?').bind(JSON.stringify(paused), admittedId).run();
    await recoverProgress({ DB: db });
    assert.equal(recoveredBodies.length, 2);
    assert.match(recoveredBodies[1], /Running tests and validation/);
    assert.match(recoveredBodies[1], /Heartbeat/);
    await recoverProgress({ DB: db });
    assert.equal(recoveredBodies.length, 2); // Active heartbeat interval is respected.
    await db.prepare("UPDATE runs SET status = 'failed' WHERE run_id = ?").bind(admittedId).run();
    await db.prepare('UPDATE run_progress SET state_json = ? WHERE run_id = ?').bind(terminalState.state_json, admittedId).run();
    assert.equal(labelCalls.filter(call => call.method === 'POST').length, 2);
    assert.equal(labelCalls.filter(call => call.method === 'DELETE').length, 1);
    assert.equal(labelCalls.some(call => /shrimp%3A(?:done|review)/.test(call.path)), false);
    // A terminal GitHub failure must persist failure and clean up with the real Workflow engine.
    runtimeYaml = DEFAULT_FACTORY_YAML.replace('maxRetries: 3', 'maxRetries: 0');
    assert.equal(await admit(env, second), true);
    const failedInstance = await bindings.FACTORY_WORKFLOW.create({ id: second, params: { runId: second } });
    for (let attempt = 0; attempt < 100; attempt++) {
      workflowStatus = await failedInstance.status();
      if (['complete', 'errored', 'terminated'].includes(workflowStatus.status)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(workflowStatus.status, 'errored');
    const failure = await db.prepare('SELECT status,error,cleanup_pending FROM runs WHERE run_id = ?').bind(second).first();
    assert.equal(failure.status, 'failed');
    assert.equal(failure.error, 'preparation_failed');
    assert.equal(failure.cleanup_pending, 0);
    assert.equal(labelCalls.some(call => call.body?.labels?.includes('shrimp:failed')), true);
    assert.equal(labelCalls.some(call => call.body?.labels?.some(label => ['shrimp:done', 'shrimp:review'].includes(label))), false);
  } finally {
    if (mf) await mf.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
