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

for (const scenario of ['success', 'execution failure', 'early draft unavailable', 'publication retry']) test(`workflow lifecycle: ${scenario}`, async t => {
  const failExecution = scenario === 'execution failure';
  const noEarlyDraft = scenario === 'early draft unavailable';
  const retryPublication = scenario === 'publication retry';
  const item = { run_id: 'run1', repository_id: 1, issue_number: 7, delivery_id: 'delivery', status: 'running', created_at: Date.now(), config_json: DEFAULT_FACTORY_YAML, cleanup_pending: 0 };
  const repo = { repository_id: 1, installation_id: 2, owner: 'owner', name: 'repo' };
  const sqls = [];
  let progressRow = null;
  const env = { DB: { prepare(sql) { let args = []; return { bind(...values) { args = values; return this; },
    async first() { return sql.includes('FROM run_progress') ? progressRow : sql.includes('FROM repositories') ? repo : item; },
    async run() {
      sqls.push(sql);
      if (sql.includes('INSERT INTO run_progress')) progressRow = { lock_owner: null, lock_until: 0, ...progressRow, state_json: args[1] };
      if (sql.includes('SET lock_owner = ?')) {
        assert.ok(progressRow?.state_json);
        if (progressRow.lock_until > args[3]) return { meta: { changes: 0 } };
        Object.assign(progressRow, { lock_owner: args[0], lock_until: args[1] });
      }
      if (sql.includes('SET lock_owner = NULL')) {
        assert.equal(progressRow.lock_owner, args[1]);
        Object.assign(progressRow, { lock_owner: null, lock_until: 0 });
      }
      if (sql.includes('SET state_json = json_set')) {
        const state = JSON.parse(progressRow.state_json);
        const attempt = sql.includes("'$.lastAttemptAt'");
        const offset = attempt ? 0 : 1;
        if (state.sequence !== args[2 + offset] || state.target !== args[3 + offset]) return { meta: { changes: 0 } };
        if (attempt) state.lastAttemptAt = args[0];
        else Object.assign(state, { delivered: args[0], lastPostedAt: args[1] });
        progressRow.state_json = JSON.stringify(state);
      }
      if (sql.includes('SET pr_url')) Object.assign(item, { pr_url: args[0], branch: args[1], base: args[2], ...(sql.includes("outcome = 'pr_created'") ? { outcome: 'pr_created' } : {}) });
      if (sql.includes("outcome = 'executed'")) Object.assign(item, { branch: args[0], base: args[1], outcome: 'executed' });
      if (sql.includes('SET status = ?')) { if (args[0] === 'completed') assert.ok(item.pr_url); item.status = args[0]; item.error = args[3]; item.cleanup_pending = args[4]; }
      if (sql.includes('SET cleanup_pending = 0')) item.cleanup_pending = 0;
      return { meta: { changes: 1 } };
    } }; } } };
  const branch = 'shrimp/issue-7-run1', baseSha = 'a'.repeat(40), draftSha = 'b'.repeat(40), treeSha = 'c'.repeat(40);
  let executed = 0, published = 0, destroyed = 0, headSha, pr;
  const requests = [], comments = [], progressPosts = [];
  const progressComments = () => comments.filter(comment => comment.body.includes('shrimp-factory:progress:'));
  globalThis.__lifecycle = { async execute(_env, id, actualRepo, issue, config, options) {
    executed++; assert.equal(id, 'run1'); assert.equal(actualRepo.repository_id, 1); assert.equal(issue.title, 'Fix this'); assert.equal(config.version, 1);
    assert.deepEqual(options.snapshot, { branch: 'main', sha: baseSha });
    assert.ok(progressPosts.some(comment => comment.body.includes('Inspect repository guidance')));
    assert.equal(published, 0);
    if (noEarlyDraft) {
      assert.equal(pr, undefined);
      assert.ok(progressPosts.some(comment => comment.target === 7 && comment.body.includes('Draft pull request unavailable; continuing progress reporting on the originating issue')));
    }
    else {
      assert.equal(pr.draft, true); assert.equal(item.pr_url, pr.html_url);
      assert.ok(progressPosts.some(comment => comment.target === 1 && comment.body.includes('Inspect repository guidance')));
      assert.equal(comments.filter(comment => comment.target === 7).length, 0);
    }
    if (failExecution) throw new Error('secret-token-must-not-persist');
    return { branch, base: 'main', summary: '</pre><script>untrusted</script>\u0000' };
  }, async publish(_env, id, actualRepo, actualBranch, options) {
    assert.equal(id, 'run1'); assert.equal(actualRepo.repository_id, 1); assert.equal(actualBranch, branch);
    assert.equal(executed, 1);
    assert.deepEqual(options, { snapshot: { branch: 'main', sha: baseSha }, publicationParent: noEarlyDraft ? undefined : draftSha });
    if (pr) assert.equal(pr.draft, true);
    published++;
    if (retryPublication && published === 1) throw new Error('transient publication failure');
    headSha = 'd'.repeat(40);
  },
  async destroy(_env, id) { assert.equal(id, 'run1'); destroyed++; } };
  t.after(() => delete globalThis.__lifecycle);
  // Mock the bundled GitHub at the HTTP boundary; use a valid JWT signer only for token exchange.
  const { generateKeyPairSync } = await import('node:crypto');
  env.GITHUB_APP_ID = '123'; env.GITHUB_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    requests.push({ url, init });
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (url.endsWith('/access_tokens')) return Response.json({ token: 'token', expires_at: new Date(Date.now() + 3600000).toISOString() });
    if (url.includes('/git/ref/heads/')) {
      assert.ok(url.endsWith(encodeURIComponent(branch)));
      return headSha ? Response.json({ object: { sha: headSha } }) : Response.json({}, { status: 404 });
    }
    if (url.endsWith(`/git/commits/${baseSha}`)) return Response.json({ tree: { sha: treeSha } });
    if (url.endsWith('/git/commits')) {
      assert.equal(executed, 0);
      assert.equal(comments.length, 0, 'early draft is attempted before public progress');
      assert.equal(init.method, 'POST'); assert.equal(body.tree, treeSha); assert.deepEqual(body.parents, [baseSha]);
      return noEarlyDraft ? Response.json({}, { status: 503 }) : Response.json({ sha: draftSha });
    }
    if (url.endsWith('/git/refs')) {
      assert.equal(init.method, 'POST'); assert.deepEqual(body, { ref: `refs/heads/${branch}`, sha: draftSha });
      headSha = body.sha; return Response.json({});
    }
    if (url.includes('/commits/')) return Response.json({ sha: baseSha });
    if (url.includes('/contents/')) { assert.match(url, /ref=a{40}$/); return Response.json({ type: 'file', encoding: 'base64', content: btoa(DEFAULT_FACTORY_YAML), size: 200 }); }
    if (url.endsWith('/repos/owner/repo')) return Response.json({ id: 1, default_branch: 'main' });
    if (/\/issues\/7$/.test(url)) return Response.json({ state: 'open', labels: [{ name: 'shrimp:ready' }], title: 'Fix this', body: 'Implement it' });
    if (url.includes('/pulls?')) return Response.json(pr ? [pr] : []);
    if (url.endsWith('/pulls')) {
      assert.equal(init.method, 'POST'); assert.equal(body.draft, true); assert.equal(pr, undefined);
      assert.equal(executed, noEarlyDraft ? 1 : 0);
      pr = { number: 1, node_id: 'PR_node_1', draft: body.draft, html_url: 'https://github.com/owner/repo/pull/1', head: { ref: branch }, base: { ref: 'main' }, body: body.body };
      return Response.json(pr);
    }
    if (url.endsWith('/pulls/1')) {
      assert.ok(pr);
      if (init.method === 'PATCH') {
        assert.equal(executed, 1); assert.ok(published > 0); assert.equal(pr.draft, true);
        Object.assign(pr, body);
      } else assert.equal(init.method, 'GET');
      return Response.json(pr);
    }
    if (url.endsWith('/graphql')) {
      assert.equal(executed, 1); assert.ok(published > 0); assert.equal(item.outcome, 'pr_created');
      assert.match(body.query, /markPullRequestReadyForReview/); assert.deepEqual(body.variables, { id: pr.node_id });
      pr.draft = false;
      return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
    }
    if (/\/issues\/comments\/\d+$/.test(url)) {
      assert.equal(init.method, 'PATCH');
      const comment = comments.find(comment => comment.id === Number(url.split('/').at(-1)));
      assert.ok(comment);
      assert.ok(progressRow.lock_owner);
      comment.body = body.body;
      progressPosts.push({ ...comment });
      return Response.json(comment);
    }
    if (/\/issues\/\d+\/comments/.test(url)) {
      const target = Number(url.match(/\/issues\/(\d+)\/comments/)[1]);
      if (init.method === 'GET') return Response.json(comments.filter(comment => comment.target === target));
      assert.equal(init.method, 'POST');
      if (body.body.includes('shrimp-factory:progress:')) {
        assert.ok(progressRow.lock_owner);
        assert.ok(progressRow.lock_until > Date.now());
        assert.equal(JSON.parse(progressRow.state_json).target, target);
      }
      const comment = { id: comments.length + 1, target, body: body.body, user: { type: 'Bot' } };
      comments.push(comment);
      progressPosts.push({ ...comment });
      return Response.json(comment);
    }
    if (url.includes('/labels')) return Response.json({});
    assert.fail(`Unexpected GitHub request: ${init.method} ${url}`);
  });
  const options = new Map();
  const execution = new FactoryWorkflow({}, env).run({ payload: { runId: 'run1' } }, { async do(name, settings, action) {
    options.set(name, settings);
    for (let attempt = 0; ; attempt++) {
      try { return await action(); }
      catch (error) { if (attempt >= settings.retries.limit) throw error; }
    }
  } });
  if (failExecution) await assert.rejects(execution, /workflow_step_failed/);
  else await execution;
  assert.equal(executed, 1); assert.equal(destroyed, 1); assert.equal(item.status, failExecution ? 'failed' : 'completed'); assert.equal(item.cleanup_pending, 0);
  assert.equal(options.get('execute-issue').retries.limit, 0); assert.equal(options.get('execute-issue').timeout, '45 minutes');
  assert.equal(published, failExecution ? 0 : retryPublication ? 2 : 1);
  assert.equal(requests.filter(r => r.url.endsWith('/pulls') && r.init.method === 'POST').length, 1);
  const progress = JSON.parse(progressRow.state_json);
  assert.equal(progress.activity, failExecution ? 'failed' : 'completed');
  assert.equal(progress.target, 1);
  assert.equal(progress.attempts['early-draft'], undefined);
  assert.equal(options.has('pickup-comment'), false);
  assert.equal(options.has('pull-request-comment'), false);
  assert.equal(comments.filter(comment => comment.target === 7).length, noEarlyDraft ? 1 : 0);
  assert.equal(comments.filter(comment => comment.target === 1).length, 1);
  assert.equal(progressComments().length, noEarlyDraft ? 2 : 1);
  assert.ok(progressPosts.length > progressComments().length);
  assert.ok(progressPosts.every(comment => comment.body.includes('<!-- shrimp-factory:progress:run1 -->')));
  assert.equal(progress.completed.includes('draft_unavailable'), noEarlyDraft);
  assert.equal(progressRow.lock_owner, null);
  assert.equal(progressRow.lock_until, 0);
  assert.ok(sqls.some(sql => sql.includes('SET lock_owner = ?')));
  assert.equal(sqls.filter(sql => sql.includes('SET lock_owner = ?')).length,
    sqls.filter(sql => sql.includes('SET lock_owner = NULL')).length);
  if (!failExecution) assert.equal(options.get('push-feature-branch').retries.limit, 3);
  if (failExecution) {
    assert.equal(item.error, 'execution_failed');
    assert.ok(!JSON.stringify(item).includes('secret-token'));
    assert.equal(pr.draft, true);
    assert.ok(!requests.some(r => r.url.endsWith('/graphql') || (r.url.endsWith('/pulls/1') && r.init.method === 'PATCH')));
    assert.ok(progressComments().some(comment => comment.target === 1 && comment.body.includes('Workflow failed; human attention required')));
    assert.ok(!JSON.stringify({ item, progressRow, comments }).includes('secret-token'));
    return;
  }
  assert.equal(pr.draft, false);
  assert.equal(requests.filter(r => r.url.endsWith('/graphql')).length, 1);
  const body = JSON.parse(requests.find(r => r.url.endsWith('/pulls/1') && r.init.method === 'PATCH').init.body).body;
  assert.equal(pr.body, body);
  assert.match(body, /Closes #7/); assert.ok(!body.includes('<script>')); assert.ok(!body.includes('\u0000'));
  assert.match(body, /&lt;\/pre&gt;&lt;script&gt;untrusted&lt;\/script&gt;/); assert.match(body, /Validation/);
  if (noEarlyDraft) assert.ok(progressPosts.some(comment => comment.target === 7 && comment.body.includes('Publishing implementation branch')));
  if (retryPublication) {
    assert.equal(progress.attempts.publication, 2);
    assert.ok(progressPosts.some(comment => comment.target === 1 && comment.body.includes('Retrying an execution or workflow operation')));
  }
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
