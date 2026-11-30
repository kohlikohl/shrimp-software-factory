import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverProgress } from '../dist/runtime/progress-recovery.js';
import { GitHub } from '../dist/runtime/github.js';
import { DEFAULT_FACTORY_YAML, parseConfig } from '../dist/runtime/config.js';
import { ACTIVITIES } from '../dist/runtime/progress.js';

const NOW = 1_000_000;
const INTERVAL = 180_000;

function run(id, status, activity = status, delivered = '', state = {}) {
  return {
    run_id: id, issue_number: 42, status, config_json: DEFAULT_FACTORY_YAML,
    started_at: 1_000, created_at: 500, repository_id: 1, installation_id: 2,
    owner: 'owner', name: 'repo', enabled: 1, max_concurrency: 1,
    state_json: JSON.stringify({ startedAt: 1_000, target: 99, sequence: 3,
      activity, completed: [activity], delivered, lastPostedAt: 0, attempts: {}, ...state }),
  };
}

function fixture(records, { queryFailure = false } = {}) {
  const rows = new Map(records.map(row => [row.run_id, row]));
  const leases = new Map();
  const queries = [];
  const env = { DB: { prepare(sql) {
    queries.push(sql);
    return {
      bind(...args) {
        return {
          async all() {
            if (queryFailure) throw new Error('SECRET_DATABASE');
            assert.equal(args.length, 1);
            assert.equal(typeof args[0], 'number');
            assert.match(sql, /WHERE \(r.status IN \('completed', 'failed'\)/);
            assert.match(sql, /json_extract\(p.state_json, '\$\.activity'\) != r.status/);
            assert.match(sql, /json_extract\(p.state_json, '\$\.delivered'\) !=/);
            assert.match(sql, /r.status IN \('starting', 'running'\)/);
            assert.match(sql, /MAX\(COALESCE\(json_extract\(p.state_json, '\$\.lastAttemptAt'\), 0\), json_extract\(p.state_json, '\$\.lastPostedAt'\)\)/);
            assert.match(sql, /<= \? - COALESCE\(json_extract\(r.config_json, '\$\.progress.intervalSeconds'\), 180\) \* 1000/);
            assert.match(sql, /ORDER BY r.updated_at LIMIT 100/);
            return { results: [...rows.values()].filter(row => {
              const state = JSON.parse(row.state_json);
              if (['completed', 'failed'].includes(row.status)) {
                return state.activity !== row.status || state.delivered !== `${state.target}:${state.sequence}`;
              }
              return ['starting', 'running'].includes(row.status) &&
                Math.max(state.lastAttemptAt ?? 0, state.lastPostedAt) <=
                  args[0] - parseConfig(row.config_json).progress.intervalSeconds * 1000;
            }).slice(0, 100) };
          },
          async first() {
            assert.match(sql, /^SELECT state_json/);
            return { state_json: rows.get(args[0]).state_json };
          },
          async run() {
            let changes = 1;
            if (sql.startsWith('INSERT INTO run_progress')) rows.get(args[0]).state_json = args[1];
            else if (sql.startsWith('UPDATE run_progress SET lock_owner = ?')) {
              const [owner, until, id, now] = args;
              changes = Number((leases.get(id)?.until ?? 0) <= now);
              if (changes) leases.set(id, { owner, until });
            } else if (sql.startsWith('UPDATE run_progress SET state_json = json_set')) {
              const delivery = sql.includes("'$.delivered'");
              const [value, id, sequence, target] = delivery ? args.slice(1) : args;
              const row = rows.get(id);
              const state = row ? JSON.parse(row.state_json) : null;
              changes = Number(state?.sequence === sequence && state?.target === target);
              if (changes) {
                if (delivery) Object.assign(state, { delivered: args[0], lastPostedAt: value });
                else state.lastAttemptAt = value;
                row.state_json = JSON.stringify(state);
              }
            } else {
              assert.match(sql, /^UPDATE run_progress SET lock_owner = NULL/);
              changes = Number(leases.get(args[0])?.owner === args[1]);
              if (changes) leases.delete(args[0]);
            }
            return { success: true, meta: { changes } };
          },
        };
      },
    };
  } } };
  return { env, rows, leases, queries, state: id => JSON.parse(rows.get(id).state_json) };
}

for (const status of ['completed', 'failed']) {
  test(`recovery delivers pending ${status} state once on its persisted target`, async t => {
    const f = fixture([run('pending', status), run('active', 'running', 'implementation', '99:3', { lastPostedAt: Date.now() }), run('done', status, status, '99:3')]);
    const posts = [];
    t.mock.method(GitHub.prototype, 'upsertProgressComment', async (...args) => { posts.push(args); return 1; });
    await recoverProgress(f.env);
    assert.equal(posts.length, 1);
    assert.equal(posts[0][0], 99);
    assert.equal(posts[0][1], '<!-- shrimp-factory:progress:pending:3 -->');
    assert.match(posts[0][2], status === 'completed' ? /— Completed/ : /— Blocked/);
    assert.doesNotMatch(posts[0][2], /Next periodic update/);
    assert.equal(f.state('pending').delivered, '99:3');
    assert.equal(f.leases.size, 0);
    await recoverProgress(f.env);
    assert.equal(posts.length, 1);
  });
}

for (const status of ['starting', 'running']) {
  test(`recovery heartbeats overdue ${status} work using its persisted marker and current activity`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const f = fixture([run('active', status, 'validation', '99:3', {
      completed: ['plan', 'implementation', 'validation'], lastPostedAt: NOW - INTERVAL,
    })]);
    const before = f.state('active');
    const posts = [];
    t.mock.method(GitHub.prototype, 'upsertProgressComment', async (...args) => { posts.push(args); return 1; });
    await recoverProgress(f.env);
    assert.equal(posts.length, 1);
    assert.equal(posts[0][0], 99);
    assert.equal(posts[0][1], '<!-- shrimp-factory:progress:active:3 -->');
    assert.ok(posts[0][2].includes(`Current activity: ${ACTIVITIES.validation}.`));
    assert.match(posts[0][2], /Heartbeat: still working; no new milestone/);
    assert.match(posts[0][2], /Elapsed: 16m 39s/);
    assert.deepEqual(f.state('active'), { ...before, lastAttemptAt: NOW, lastPostedAt: NOW });
    assert.equal(f.leases.size, 0);
    await recoverProgress(f.env);
    assert.equal(posts.length, 1);
  });
}

for (const timestamp of ['lastPostedAt', 'lastAttemptAt']) {
  test(`active recovery makes no traffic before its interval since ${timestamp}`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const active = run('active', 'running', 'implementation', '99:3', { [timestamp]: NOW - 30_000 + 1 });
    active.config_json = DEFAULT_FACTORY_YAML.replace('intervalSeconds: 180', 'intervalSeconds: 30');
    const f = fixture([active, run('queued', 'queued', 'plan')]);
    const before = f.state('active');
    const post = t.mock.method(GitHub.prototype, 'upsertProgressComment', async () => 1);
    await recoverProgress(f.env);
    assert.equal(post.mock.callCount(), 0);
    assert.equal(f.queries.length, 1);
    assert.deepEqual(f.state('active'), before);
    t.mock.timers.tick(1);
    await recoverProgress(f.env);
    assert.equal(post.mock.callCount(), 1);
  });
}

test('recovery cannot overwrite or deliver a newer workflow event arriving during GitHub posting', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const f = fixture([run('active', 'running', 'implementation', '99:3')]);
  let newer;
  const post = t.mock.method(GitHub.prototype, 'upsertProgressComment', async () => {
    newer = { ...f.state('active'), activity: 'validation', sequence: 4,
      completed: ['implementation', 'validation'], attempts: { validation: 2 } };
    f.rows.get('active').state_json = JSON.stringify(newer);
    return 1;
  });
  await recoverProgress(f.env);
  assert.equal(post.mock.callCount(), 1);
  assert.deepEqual(f.state('active'), newer);
  assert.equal(f.state('active').delivered, '99:3');
  assert.equal(f.state('active').lastPostedAt, 0);
  assert.equal(f.leases.size, 0);
});

test('recovery advances stale activity to the terminal run status', async t => {
  const f = fixture([run('stale', 'failed', 'implementation', '99:3')]);
  const post = t.mock.method(GitHub.prototype, 'upsertProgressComment', async () => 1);
  await recoverProgress(f.env);
  assert.equal(post.mock.callCount(), 1);
  assert.equal(f.state('stale').activity, 'failed');
  assert.equal(f.state('stale').sequence, 4);
  assert.equal(f.state('stale').delivered, '99:4');
});

test('malformed and disabled configs do not prevent other terminal deliveries', async t => {
  const malformed = run('malformed', 'failed');
  malformed.config_json = 'SECRET_INVALID_CONFIG';
  const disabled = run('disabled', 'completed');
  disabled.config_json = DEFAULT_FACTORY_YAML.replace('progress:\n  enabled: true', 'progress:\n  enabled: false');
  const f = fixture([malformed, disabled, run('healthy', 'completed')]);
  const post = t.mock.method(GitHub.prototype, 'upsertProgressComment', async () => 1);
  await assert.doesNotReject(recoverProgress(f.env));
  assert.equal(post.mock.callCount(), 1);
  assert.equal(f.state('healthy').delivered, '99:3');
  assert.equal(f.state('disabled').delivered, '');
});

test('GitHub errors stay private, release leases, and leave terminal delivery retryable', async t => {
  const f = fixture([run('outage', 'failed'), run('healthy', 'completed')]);
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(JSON.parse(line)));
  let fail = true;
  const posts = [];
  t.mock.method(GitHub.prototype, 'upsertProgressComment', async (target, marker, body) => {
    posts.push({ target, marker, body });
    if (fail && marker.includes(':outage:')) throw new Error('SECRET_GITHUB_RESPONSE');
    return 1;
  });
  await assert.doesNotReject(recoverProgress(f.env));
  assert.equal(f.state('outage').delivered, '');
  assert.equal(f.state('healthy').delivered, '99:3');
  assert.equal(f.leases.size, 0);
  assert.deepEqual(logs, [{ service: 'shrimp-factory', event: 'progress_reporting_failed', runId: 'outage' }]);
  fail = false;
  await recoverProgress(f.env);
  assert.equal(f.state('outage').delivered, '99:3');
  assert.equal(posts.length, 3);
  assert.equal(posts[0].marker, posts[2].marker);
  assert.doesNotMatch(JSON.stringify({ logs, posts }), /SECRET_/);
});

test('database recovery failures are swallowed with a safe diagnostic and no public traffic', async t => {
  const f = fixture([], { queryFailure: true });
  const logs = [];
  t.mock.method(console, 'log', line => logs.push(JSON.parse(line)));
  const post = t.mock.method(GitHub.prototype, 'upsertProgressComment', async () => 1);
  await assert.doesNotReject(recoverProgress(f.env));
  assert.equal(post.mock.callCount(), 0);
  assert.deepEqual(logs, [{ service: 'shrimp-factory', event: 'progress_recovery_failed' }]);
});
