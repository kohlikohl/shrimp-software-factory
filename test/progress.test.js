import test from 'node:test';
import assert from 'node:assert/strict';
import { progress } from '../dist/init/progress.js';
import { run } from '../dist/init/process.js';

test('slow provisioning stages report elapsed time and stop heartbeats on completion', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
  const logs = [];
  let finish;
  const work = progress('Building image', () => new Promise(resolve => { finish = resolve; }), line => logs.push(line));
  assert.deepEqual(logs, ['→ Building image']);
  t.mock.timers.tick(15_000);
  assert.equal(logs.at(-1), '  Still working: Building image (15s elapsed)');
  t.mock.timers.tick(60_000);
  assert.equal(logs.at(-1), '  Still working: Building image (1m 15s elapsed)');
  finish('done');
  assert.equal(await work, 'done');
  assert.equal(logs.at(-1), '✓ Building image (1m 15s)');
  const count = logs.length;
  t.mock.timers.tick(30_000);
  assert.equal(logs.length, count);
});

test('failed stages retain original errors, hide error bodies, and clear heartbeats', async t => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 0 });
  const logs = [];
  const error = new Error('sensitive provider response');
  await assert.rejects(progress('Uploading secrets', async () => { throw error; }, line => logs.push(line)), value => value === error);
  assert.deepEqual(logs, ['→ Uploading secrets', '✗ Uploading secrets (0s)']);
  t.mock.timers.tick(30_000);
  assert.equal(logs.length, 2);
});

test('process runner streams stdout/stderr before completion while retaining command results', async () => {
  const events = [];
  let completed = false;
  const result = await run(process.execPath, ['-e', "process.stdout.write('building'); setTimeout(() => process.stderr.write('pushing'), 30)"], {
    onOutput(stream, data) { assert.equal(completed, false); events.push({ stream, data }); },
  });
  completed = true;
  assert.equal(result.stdout, 'building');
  assert.equal(result.stderr, 'pushing');
  assert.equal(events.filter(event => event.stream === 'stdout').map(event => event.data).join(''), 'building');
  assert.equal(events.filter(event => event.stream === 'stderr').map(event => event.data).join(''), 'pushing');
});
