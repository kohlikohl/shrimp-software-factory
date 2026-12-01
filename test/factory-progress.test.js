import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVITIES, ProgressReporter } from '../dist/runtime/progress.js';

const RUN_ID = 'run-123';
const START = 1_000_000;
const INTERVAL = 30_000;
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture({ enabled = true, failure, post } = {}) {
  const rows = new Map();
  const leases = new Map();
  const queries = [];
  const posts = [];
  const comments = new Map();
  const DB = {
    prepare(sql) {
      queries.push(sql);
      return {
        bind(...args) {
          return {
            async first() {
              if (failure === 'read') throw new Error('private database details');
              assert.match(sql, /^SELECT state_json FROM run_progress/);
              return rows.has(args[0]) ? { state_json: rows.get(args[0]) } : null;
            },
            async run() {
              if (failure === 'write') throw new Error('private database details');
              if (sql.startsWith('INSERT INTO run_progress')) {
                rows.set(args[0], args[1]);
                return { success: true, meta: { changes: 1 } };
              }
              if (sql.startsWith('UPDATE run_progress SET lock_owner = ?')) {
                const [owner, until, id, now] = args;
                const acquired = rows.has(id) && (leases.get(id)?.until ?? 0) <= now;
                if (acquired) leases.set(id, { owner, until });
                return { success: true, meta: { changes: Number(acquired) } };
              }
              if (sql.startsWith('UPDATE run_progress SET state_json = json_set')) {
                const delivery = sql.includes("'$.delivered'");
                const [value, id, sequence, target] = delivery ? args.slice(1) : args;
                const state = rows.has(id) ? JSON.parse(rows.get(id)) : null;
                const changes = Number(state?.sequence === sequence && state?.target === target);
                if (changes) {
                  if (delivery) Object.assign(state, { delivered: args[0], lastPostedAt: value });
                  else state.lastAttemptAt = value;
                  rows.set(id, JSON.stringify(state));
                }
                return { success: true, meta: { changes } };
              }
              assert.match(sql, /^UPDATE run_progress SET lock_owner = NULL/);
              const released = leases.get(args[0])?.owner === args[1];
              if (released) leases.delete(args[0]);
              return { success: true, meta: { changes: Number(released) } };
            },
          };
        },
      };
    },
  };
  const github = {
    async upsertProgressComment(target, marker, body) {
      if (failure === 'github') throw new Error('private GitHub response');
      posts.push({ target, marker, body });
      if (post) await post({ target, marker, body });
      comments.set(`${target}:${marker}`, body);
      return comments.size;
    },
  };
  return {
    rows, leases, queries, posts, comments,
    reporter: (startedAt = START) => new ProgressReporter({ DB }, github, RUN_ID, 42, startedAt, { enabled, intervalSeconds: INTERVAL / 1000 }),
    state: () => JSON.parse(rows.get(RUN_ID)),
  };
}

function clock(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: START });
}

test('factory progress starts with a safe plan and a bounded checklist', async t => {
  clock(t);
  const f = fixture();
  await f.reporter().report('plan');
  assert.equal(f.posts.length, 1);
  const { target, marker, body } = f.posts[0];
  assert.equal(target, 42);
  assert.equal(marker, `<!-- shrimp-factory:progress:${RUN_ID} -->`);
  assert.match(body, /## Shrimp Software Factory — In progress/);
  assert.ok(body.includes(`Current activity: ${ACTIVITIES.plan}.`));
  assert.match(body, /Elapsed: 0m 0s/);
  assert.equal((body.match(/- \[ \]/g) || []).length, 5);
  assert.match(body, /Blockers: None reported/);
  assert.match(body, /Next periodic update in 30 seconds/);
});

test('Pi events report only factory categories, never raw arguments, output, or model text', async t => {
  clock(t);
  const f = fixture();
  const reporter = f.reporter();
  const cases = [
    [{ type: 'tool_execution_start', category: 'dependencies' }, 'dependencies'],
    [{ type: 'tool_execution_end', category: 'dependencies' }, 'dependencies_done'],
    [{ type: 'tool_execution_start', category: 'validation' }, 'validation'],
    [{ type: 'tool_execution_end', category: 'validation' }, 'validated'],
    [{ type: 'tool_execution_start', category: 'review' }, 'review'],
    [{ type: 'tool_execution_end', category: 'review' }, 'reviewed'],
    [{ type: 'tool_execution_start', category: 'delegation' }, 'delegation'],
    [{ type: 'tool_execution_end', category: 'delegation' }, 'delegated'],
    [{ type: 'tool_execution_start', tool: 'edit' }, 'implementation'],
    [{ type: 'tool_execution_end', tool: 'write' }, 'milestone'],
    [{ type: 'tool_execution_end', category: 'validation', error: true }, 'tool_failed'],
    [{ type: 'agent_settled' }, 'settled'],
  ];
  for (const [event, activity] of cases) {
    reporter.piEvent({ ...event, args: { command: 'SECRET_ARGUMENT' }, output: 'SECRET_OUTPUT', text: 'SECRET_MODEL_TEXT', message: 'SECRET_ERROR' });
    await flush();
    assert.equal(f.posts.length, cases.findIndex(entry => entry[1] === activity) + 1);
    assert.ok(f.posts.at(-1).body.includes(`Current activity: ${ACTIVITIES[activity]}.`));
  }
  const count = f.posts.length;
  for (const event of [{ type: 'message_update', text: 'SECRET_MODEL_TEXT' }, { type: 'tool_execution_start', tool: 'bash', args: 'SECRET_ARGUMENT' }, { type: 'unknown' }]) reporter.piEvent(event);
  await flush();
  assert.equal(f.posts.length, count);
  assert.doesNotMatch(JSON.stringify(f.posts), /SECRET_/);
  assert.doesNotMatch([...f.rows.values()].join(''), /SECRET_/);
});

test('consecutive identical activities deduplicate while changed activities update one comment', async t => {
  clock(t);
  const f = fixture();
  const reporter = f.reporter();
  await reporter.report('implementation');
  for (let i = 0; i < 5; i++) reporter.piEvent({ type: 'tool_execution_start', tool: 'edit' });
  await reporter.report('implementation');
  assert.equal(f.posts.length, 1);
  await reporter.report('milestone');
  await reporter.report('implementation');
  assert.equal(f.posts.length, 3);
  assert.equal(f.state().activity, 'implementation');
  assert.equal(f.state().sequence, 3);
  assert.equal(f.comments.size, 1);
});

test('validation after editing immediately updates current activity in the same comment', async t => {
  clock(t);
  const f = fixture();
  const reporter = f.reporter();
  for (const event of [
    { type: 'tool_execution_start', category: 'validation' },
    { type: 'tool_execution_start', tool: 'edit' },
    { type: 'tool_execution_start', category: 'validation' },
  ]) {
    reporter.piEvent(event);
    await flush();
  }
  assert.equal(f.state().activity, 'validation');
  assert.equal(f.state().sequence, 3);
  assert.equal(f.posts.length, 3);
  assert.equal(f.comments.size, 1);
  assert.ok(f.posts.at(-1).body.includes(`Current activity: ${ACTIVITIES.validation}.`));
  t.mock.timers.tick(INTERVAL);
  await reporter.heartbeat();
  assert.ok(f.posts.at(-1).body.includes(`Current activity: ${ACTIVITIES.validation}.`));
});

test('provider retry events report safe retry, recovery, and exhausted retry activities', async t => {
  clock(t);
  const f = fixture();
  const reporter = f.reporter();
  reporter.piEvent({ type: 'retry_start', message: 'SECRET_PROVIDER', attempt: 2 });
  await flush();
  assert.equal(f.state().activity, 'retry');
  reporter.piEvent({ type: 'retry_end', error: false, result: 'SECRET_RESULT' });
  await flush();
  assert.equal(f.posts.length, 2);
  assert.equal(f.state().activity, 'recovered');
  reporter.piEvent({ type: 'retry_end', error: true, message: 'SECRET_ERROR' });
  await flush();
  assert.equal(f.state().activity, 'tool_failed');
  assert.equal(f.posts.length, 3);
  assert.doesNotMatch(JSON.stringify(f.posts) + [...f.rows.values()].join(''), /SECRET_/);
});

test('a concurrent reporter denied the post lease makes no public request and can replay later', async t => {
  clock(t);
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const f = fixture({ post: () => blocked });
  const first = f.reporter().report('plan');
  await flush();
  assert.equal(f.posts.length, 1);
  assert.equal(f.leases.size, 1);
  const second = f.reporter();
  await second.report('plan');
  assert.equal(f.posts.length, 1);
  assert.equal(f.state().delivered, '');
  release();
  await first;
  assert.equal(f.leases.size, 0);
  await second.report('plan');
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[0].marker, f.posts[1].marker);
  assert.equal(f.comments.size, 1);
  assert.equal(f.state().delivered, '42:1');
});

for (const change of ['activity', 'target']) {
  test(`a stale heartbeat cannot overwrite or mark delivered a newer ${change} during its GitHub post`, async t => {
    clock(t);
    let release;
    let block = false;
    const pending = new Promise(resolve => { release = resolve; });
    const f = fixture({ post: () => block ? pending : undefined });
    await f.reporter().report('plan');
    t.mock.timers.tick(INTERVAL);
    block = true;
    const heartbeat = f.reporter().heartbeat();
    await flush();
    assert.equal(f.posts.length, 2);
    const newer = f.reporter();
    if (change === 'activity') await newer.report('validation');
    else await newer.target(99);
    const persisted = f.state();
    assert.equal(persisted.activity, change === 'activity' ? 'validation' : 'plan');
    assert.equal(persisted.target, change === 'target' ? 99 : 42);
    assert.notEqual(persisted.delivered, `${persisted.target}:${persisted.sequence}`);
    release();
    await heartbeat;
    assert.deepEqual(f.state(), persisted);
    assert.equal(f.leases.size, 0);
    block = false;
    await f.reporter().report(persisted.activity);
    assert.equal(f.state().delivered, `${persisted.target}:${persisted.sequence}`);
  });
}

test('a lost GitHub response releases its lease and replay reconciles the same marker', async t => {
  clock(t);
  t.mock.method(console, 'log', () => {});
  const publicComments = new Map();
  let loseResponse = true;
  const f = fixture({ post: ({ marker, body }) => {
    publicComments.set(marker, body);
    if (loseResponse) throw new Error('private lost response');
  } });
  await f.reporter().report('completed');
  assert.equal(f.state().delivered, '');
  assert.equal(f.leases.size, 0);
  loseResponse = false;
  await f.reporter().report('completed');
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[0].marker, f.posts[1].marker);
  assert.equal(publicComments.size, 1);
  assert.equal(f.state().delivered, '42:1');
  assert.equal(f.leases.size, 0);
});

test('heartbeats update the same marker with elapsed time, without a new milestone', async t => {
  clock(t);
  const f = fixture();
  const reporter = f.reporter();
  await reporter.report('plan');
  t.mock.timers.tick(INTERVAL - 1);
  await reporter.heartbeat();
  assert.equal(f.posts.length, 1);
  t.mock.timers.tick(1);
  await reporter.heartbeat();
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[1].marker, f.posts[0].marker);
  assert.equal(f.comments.size, 1);
  assert.match(f.posts[1].body, /Elapsed: 0m 30s/);
  assert.match(f.posts[1].body, /Heartbeat: still working; no new milestone/);
  t.mock.timers.tick(60_000);
  await reporter.heartbeat();
  assert.match(f.posts.at(-1).body, /Elapsed: 1m 30s/);
  assert.equal(f.state().sequence, 1);
});

for (const fails of [false, true]) {
  test(`silent work receives periodic updates and stops its timer after ${fails ? 'failure' : 'completion'}`, async t => {
    clock(t);
    const f = fixture();
    let finish;
    let started = false;
    const error = new Error('original work failure');
    const work = f.reporter().during('implementation', 'implementation', () => {
      started = true;
      return new Promise((resolve, reject) => { finish = () => fails ? reject(error) : resolve('result'); });
    });
    const result = fails ? assert.rejects(work, value => value === error) : work;
    await flush();
    assert.equal(started, true);
    for (let i = 1; i <= 3; i++) {
      t.mock.timers.tick(INTERVAL);
      await flush();
      assert.equal(f.posts.length, i + 1);
      assert.match(f.posts.at(-1).body, /Heartbeat: still working/);
    }
    assert.equal(f.comments.size, 1);
    finish();
    assert.equal(await result, fails ? undefined : 'result');
    const count = f.posts.length;
    t.mock.timers.tick(INTERVAL * 4);
    await flush();
    assert.equal(f.posts.length, count);
  });
}

test('durable state survives a new reporter and reports retried workflow operations', async t => {
  clock(t);
  const f = fixture();
  await f.reporter().during('agent', 'implementation', async () => 'first');
  const marker = f.posts[0].marker;
  t.mock.timers.tick(INTERVAL);
  const resumed = f.reporter(Date.now());
  await resumed.report('implementation');
  assert.equal(f.posts.length, 1);
  await resumed.heartbeat();
  assert.equal(f.posts.at(-1).marker, marker);
  assert.match(f.posts.at(-1).body, /Elapsed: 0m 30s/);
  assert.equal(await resumed.during('agent', 'implementation', async () => 'retry result'), 'retry result');
  assert.equal(f.state().attempts.agent, 2);
  assert.equal(f.state().sequence, 3);
  assert.ok(f.posts.at(-2).body.includes(`Current activity: ${ACTIVITIES.retry}.`));
  assert.ok(f.posts.at(-1).body.includes(`Current activity: ${ACTIVITIES.implementation}.`));
  assert.equal(f.state().activity, 'implementation');
  assert.equal(f.posts.at(-1).marker, marker);
  assert.equal(f.comments.size, 1);
});

for (const failure of ['read', 'write', 'github']) {
  test(`${failure} reporting errors never fail work or expose error details`, async t => {
    clock(t);
    const logs = [];
    t.mock.method(console, 'log', line => logs.push(line));
    const f = fixture({ failure });
    const reporter = f.reporter();
    await reporter.report('plan');
    await reporter.heartbeat();
    await reporter.target(99);
    assert.equal(await reporter.during('work', 'implementation', async () => 'success'), 'success');
    const original = new Error('original work failure');
    await assert.rejects(reporter.during('failed-work', 'validation', async () => { throw original; }), value => value === original);
    assert.ok(logs.length > 0);
    for (const line of logs) assert.deepEqual(JSON.parse(line), { service: 'shrimp-factory', event: 'progress_reporting_failed', runId: RUN_ID });
    assert.doesNotMatch(JSON.stringify(f.posts), /private/);
  });
}

test('progress migrates from the issue to the PR and persists the target', async t => {
  clock(t);
  const f = fixture();
  const reporter = f.reporter();
  await reporter.report('pull_request');
  await reporter.target(99);
  assert.deepEqual(f.posts.map(post => post.target), [42, 99]);
  assert.equal(f.posts[0].marker, f.posts[1].marker);
  await reporter.target(99);
  assert.equal(f.posts.length, 2);
  await f.reporter().report('completed');
  assert.equal(f.posts.at(-1).target, 99);
  assert.match(f.posts.at(-1).body, /— Completed/);
  assert.doesNotMatch(f.posts.at(-1).body, /Next periodic update/);
  assert.equal(f.state().target, 99);
});

for (const terminal of ['failed', 'completed']) {
  test(`milestones, heartbeats, ${terminal}, and replay edit one comment per destination`, async t => {
    clock(t);
    const f = fixture();
    const reporter = f.reporter();
    await reporter.target(99);
    await reporter.report('plan');
    await reporter.report('implementation');
    await reporter.report('validation');
    await reporter.report('implementation');
    t.mock.timers.tick(INTERVAL);
    await reporter.heartbeat();
    await reporter.report(terminal);
    const count = f.posts.length;
    await f.reporter().report(terminal);
    assert.equal(f.posts.length, count, 'delivered replay makes no public request');
    assert.ok(count > 1, 'report trace contains multiple updates');
    assert.equal(f.comments.size, 1, 'updates mutate a single actual comment');
    assert.ok(f.posts.every(post => post.target === 99 && post.marker === `<!-- shrimp-factory:progress:${RUN_ID} -->`));
    assert.match([...f.comments.values()][0], terminal === 'failed' ? /— Blocked/ : /— Completed/);
  });
}

test('disabled reporting performs no database or GitHub traffic, including during work', async t => {
  clock(t);
  const f = fixture({ enabled: false });
  const reporter = f.reporter();
  await reporter.report('plan');
  reporter.piEvent({ type: 'tool_execution_start', tool: 'edit' });
  await reporter.heartbeat();
  await reporter.target(99);
  assert.equal(await reporter.during('work', 'implementation', async () => {
    t.mock.timers.tick(INTERVAL * 10);
    await flush();
    return 'result';
  }), 'result');
  assert.deepEqual(f.queries, []);
  assert.deepEqual(f.posts, []);
  assert.equal(f.rows.size, 0);
});
