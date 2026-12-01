import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { GitHub } from '../dist/runtime/github.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const sha = 'a'.repeat(40), tree = 'b'.repeat(40), head = 'c'.repeat(40);
const pr = { number: 7, html_url: 'https://github.com/owner/repo/pull/7', head: { ref: 'factory/test' }, base: { ref: 'main' }, draft: true, node_id: 'PR_test' };
function client(handler) {
  const tokens = [];
  const calls = [];
  const github = new GitHub({ GITHUB_APP_ID: '1', GITHUB_PRIVATE_KEY: privateKey }, { owner: 'owner', name: 'repo', repository_id: 1, installation_id: 2 }, async (url, init) => {
    const path = new URL(url).pathname.replace('/repos/owner/repo', '') + new URL(url).search;
    const body = init.body && JSON.parse(init.body);
    if (path.endsWith('/access_tokens')) {
      tokens.push(body.permissions);
      return Response.json({ token: body.permissions.contents, expires_at: new Date(Date.now() + 3600000).toISOString() });
    }
    calls.push({ path, method: init.method, body, token: init.headers.Authorization, signal: init.signal });
    return handler(path, init.method, body, init.headers.Authorization);
  });
  return { github, tokens, calls };
}
const missing = () => new Response(null, { status: 404 });

test('draft creates deterministic empty commit with write token and reconciles lost ref and PR responses', async () => {
  let ref, pull;
  const commits = [];
  const { github, tokens, calls } = client((path, method, body, token) => {
    if (path.startsWith('/pulls?')) return Response.json(pull ? [pull] : []);
    if (path === '/git/ref/heads/factory%2Ftest') return ref ? Response.json({ object: { sha: ref } }) : missing();
    if (path === `/git/commits/${sha}`) return Response.json({ tree: { sha: tree } });
    if (path === '/git/commits') {
      assert.equal(token, 'Bearer write');
      commits.push(body);
      return Response.json({ sha: head });
    }
    if (path === '/git/refs') { ref = body.sha; throw new Error('Lost response'); }
    if (path === '/pulls' && method === 'POST') {
      assert.equal(body.draft, true);
      assert.equal(body.body, 'Closes #3');
      pull = pr;
      throw new Error('Lost response');
    }
    assert.fail(`Unexpected ${method} ${path}`);
  });
  assert.deepEqual(await github.ensureDraftPullRequest('factory/test', { sha, branch: 'main' }, 'Working', 'Closes #3'), { pr, headSha: head });
  assert.ok(calls.every(call => call.signal === calls[0].signal));
  const before = calls.length;
  assert.deepEqual(await github.ensureDraftPullRequest('factory/test', { sha, branch: 'main' }, 'Working', 'Closes #3'), { pr, headSha: head });
  assert.equal(calls.slice(before).some(call => call.method !== 'GET'), false);
  assert.deepEqual(commits[0].parents, [sha]);
  assert.equal(commits[0].tree, tree);
  assert.deepEqual(commits[0].author, commits[0].committer);
  assert.equal(commits[0].author.date, '2000-01-01T00:00:00Z');
  assert.ok(tokens.some(token => token.contents === 'write'));
});

test('draft retry after lost commit response sends identical commit and never updates an existing branch', async () => {
  const commits = [];
  let ref;
  const { github, calls } = client((path, method, body) => {
    if (path.startsWith('/pulls?')) return Response.json([]);
    if (path.startsWith('/git/ref/heads/')) return ref ? Response.json({ object: { sha: ref } }) : missing();
    if (path === `/git/commits/${sha}`) return Response.json({ tree: { sha: tree } });
    if (path === '/git/commits') { commits.push(body); if (commits.length === 1) throw new Error('Lost commit'); return Response.json({ sha: head }); }
    if (path === '/git/refs') { ref = head; return Response.json({}); }
    if (path === '/pulls') return Response.json(pr);
    assert.fail(`Unexpected ${method} ${path}`);
  });
  await assert.rejects(github.ensureDraftPullRequest('factory/test', { sha, branch: 'main' }, 'Title', 'Closes #3'), /Lost commit/);
  await github.ensureDraftPullRequest('factory/test', { sha, branch: 'main' }, 'Title', 'Closes #3');
  assert.deepEqual(commits[0], commits[1]);
  ref = 'd'.repeat(40);
  const before = calls.length;
  const result = await github.ensureDraftPullRequest('factory/test', { sha, branch: 'main' }, 'Title', 'Closes #3');
  assert.equal(result.headSha, ref);
  assert.equal(calls.slice(before).some(call => call.path.startsWith('/git/') && call.method !== 'GET'), false);
  ref = 'not-a-sha';
  await assert.rejects(github.ensureDraftPullRequest('factory/test', { sha, branch: 'main' }, 'Title', 'Body'), /Invalid branch commit/);
});

test('PR creation stays backwards compatible; summary update and ready mutation reconcile retries', async () => {
  let draft = true, mutations = 0;
  const { github, calls } = client((path, method, body) => {
    if (path.startsWith('/pulls?')) return Response.json([]);
    if (path === '/pulls') { assert.equal(Object.hasOwn(body, 'draft'), false); return Response.json(pr); }
    if (path === '/pulls/7') return Response.json({ ...pr, draft });
    if (path === '/graphql') {
      mutations++;
      assert.deepEqual(body.variables, { id: 'PR_test' });
      assert.match(body.query, /markPullRequestReadyForReview/);
      draft = false;
      throw new Error('Lost ready response');
    }
    assert.fail(`Unexpected ${method} ${path}`);
  });
  await github.ensurePullRequest('factory/test', 'main', 'Title', 'Body');
  await github.updatePullRequest(7, 'Final title', 'Final summary');
  assert.deepEqual(calls.find(call => call.method === 'PATCH').body, { title: 'Final title', body: 'Final summary' });
  await github.markPullRequestReady(7);
  await github.markPullRequestReady(7);
  assert.equal(mutations, 1);
});

test('progress paginates bot-only markers and always PATCHes the matching comment', async () => {
  const marker = '<!-- shrimp:run:123 -->';
  const { github, calls } = client((path, method, body) => {
    if (path.endsWith('page=1')) return Response.json(Array.from({ length: 100 }, (_, id) => ({ id, body: marker, user: { type: 'User' } })));
    if (path.endsWith('page=2')) return Response.json([{ id: 101, body: `prefix ${marker}\nold`, user: { type: 'Bot' } }]);
    if (path === '/issues/comments/101' && method === 'PATCH') { assert.equal(body.body, `${marker}\nheartbeat`); return Response.json({ id: 101 }); }
    assert.fail(`Unexpected ${method} ${path}`);
  });
  assert.equal(await github.upsertProgressComment(7, marker, 'heartbeat'), 101);
  assert.equal(calls.some(call => call.method === 'POST'), false);
});

test('progress reconciles lost POST before retry and does not create duplicates', async () => {
  let comments = [], posts = 0, patches = 0;
  const { github } = client((path, method, body) => {
    if (method === 'GET') return Response.json(comments);
    if (path === '/issues/7/comments' && method === 'POST') {
      posts++;
      comments = [{ id: 9, body: body.body, user: { type: 'Bot' } }];
      throw new Error('Lost comment response');
    }
    if (path === '/issues/comments/9' && method === 'PATCH') { patches++; comments[0].body = body.body; return Response.json(comments[0]); }
    assert.fail(`Unexpected ${method} ${path}`);
  });
  assert.equal(await github.upsertProgressComment(7, '<!-- run -->', 'First'), 9);
  assert.equal(await github.upsertProgressComment(7, '<!-- run -->', 'Heartbeat'), 9);
  assert.equal(posts, 1);
  assert.equal(patches, 2);
  assert.equal(comments[0].body, '<!-- run -->\nHeartbeat');
});

for (const stableExists of [false, true]) {
  test(`progress ${stableExists ? 'prefers exact stable marker' : 'reuses latest legacy sequence comment'} without POST`, async () => {
    const marker = '<!-- shrimp-factory:progress:run-123 -->';
    const comments = [
      { id: 1, body: '<!-- shrimp-factory:progress:run-123:9 -->', user: { type: 'Bot' } },
      { id: 2, body: '<!-- shrimp-factory:progress:run-123:10 -->', user: { type: 'Bot' } },
      { id: 3, body: '<!-- shrimp-factory:progress:run-123:11 -->', user: { type: 'User' } },
      { id: 4, body: '<!-- shrimp-factory:progress:run-1234:99 -->', user: { type: 'Bot' } },
      { id: 5, body: '<!-- shrimp-factory:progress:run-123:invalid -->', user: { type: 'Bot' } },
    ];
    if (stableExists) comments.unshift({ id: 6, body: `${marker}\nold`, user: { type: 'Bot' } });
    const expected = stableExists ? 6 : 2;
    const { github, calls } = client((path, method, body) => {
      if (method === 'GET') return Response.json(comments);
      assert.equal(method, 'PATCH');
      assert.equal(path, `/issues/comments/${expected}`);
      comments.find(comment => comment.id === expected).body = body.body;
      return Response.json({ id: expected });
    });
    for (const activity of ['Milestone', 'Heartbeat', 'Failed', 'Completed', 'Replay']) {
      assert.equal(await github.upsertProgressComment(7, marker, activity), expected);
    }
    assert.equal(calls.filter(call => call.method === 'POST').length, 0);
    assert.equal(comments.length, stableExists ? 6 : 5);
    assert.equal(comments.find(comment => comment.id === expected).body, `${marker}\nReplay`);
  });
}

test('one reporting deadline covers authentication and pagination without issuing writes after expiry', async t => {
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', milliseconds => {
    assert.equal(milliseconds, 5000);
    return controller.signal;
  });
  const signals = [];
  const github = new GitHub({ GITHUB_APP_ID: '1', GITHUB_PRIVATE_KEY: privateKey },
    { owner: 'owner', name: 'repo', repository_id: 1, installation_id: 2 }, async (url, init) => {
      signals.push(init.signal);
      if (url.endsWith('/access_tokens')) return Response.json({ token: 'token', expires_at: new Date(Date.now() + 3600000).toISOString() });
      assert.equal(init.method, 'GET');
      controller.abort();
      return Response.json(Array.from({ length: 100 }, () => ({ body: 'unrelated', user: { type: 'Bot' } })));
    });
  await assert.rejects(github.upsertProgressComment(7, '<!-- deadline -->', 'Safe update'), { name: 'AbortError' });
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal === controller.signal));
});
