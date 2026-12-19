import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { browserSmoke } from '../dist/browser.js';
import { getBrowserAdminToken } from '../dist/init/state.js';

const exec = promisify(execFile);
const id = 'shrimp-0123456789abcdef01234567';
const url = `https://${id}.example.workers.dev`;
const runId = '12345678-1234-1234-1234-123456789abc';
function fixture() {
  const state = { id, accountId: 'account', url };
  const records = new Map([
    ['cloudflare', { provider: 'cloudflare', config: { accountId: state.accountId } }],
    ['deployment:account', { provider: 'deployment:account', config: state }],
  ]);
  const store = { get: async key => records.get(key), set: async value => { records.set(value.provider, value); } };
  return { store, state, records };
}
const report = () => Response.json({ runId, status: 'passed', checks: ['app reachable', 'interaction passed'] });

test('smoke requires initialized deployment and credentials before network access', async () => {
  let calls = 0;
  const request = async () => { calls++; return report(); };
  await assert.rejects(browserSmoke({ get: async () => undefined }, { fetch: request }), /shrimp init/);
  const { store } = fixture();
  await assert.rejects(browserSmoke(store, { fetch: request }), /shrimp init/);
  assert.equal(calls, 0);
});

test('smoke sends bearer only to bound deployment and returns validated report', async () => {
  const { store, state } = fixture();
  const token = await getBrowserAdminToken(store, state, true);
  let calls = 0;
  const result = await browserSmoke(store, { fetch: async (target, options) => {
    calls++;
    assert.equal(String(target), `${url}/__shrimp/browser/smoke`);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return report();
  } });
  assert.equal(calls, 1);
  assert.equal(result.status, 'passed');
  assert.equal(result.screenshotPath, `/__shrimp/browser/artifacts/${runId}/screenshot.png`);
  assert.equal(JSON.stringify(result).includes(token), false);
});

test('smoke refuses unsafe saved URLs without sending a credential', async () => {
  for (const bad of ['https://evil.example', `${url}@evil.example`, `${url}/path`, `${url}?token=bad`, `${url}#bad`, url.replace('https:', 'http:')]) {
    const { store, state } = fixture();
    await getBrowserAdminToken(store, state, true);
    state.url = bad;
    await assert.rejects(browserSmoke(store, { fetch: async () => { assert.fail('network called'); } }), /Invalid saved deployment URL/);
  }
});

test('smoke never prints error bodies or raw network errors with credentials', async () => {
  const { store, state } = fixture();
  const token = await getBrowserAdminToken(store, state, true);
  for (const status of [401, 403, 409, 500]) {
    await assert.rejects(browserSmoke(store, { fetch: async () => new Response(token, { status }) }), error => !error.message.includes(token) && /rejected|active|failed/.test(error.message));
  }
  await assert.rejects(browserSmoke(store, { fetch: async () => { throw new Error(token); } }), error => !error.message.includes(token));
});

test('smoke failures expose safe run and stage diagnostics but no raw exception text', async () => {
  const { store, state } = fixture();
  const token = await getBrowserAdminToken(store, state, true);
  await assert.rejects(browserSmoke(store, { fetch: async () => Response.json({
    runId, status: 'failed', stage: 'navigation', code: 'rpc_serialization_disabled',
    message: token, stack: token, authorization: token,
  }, { status: 502 }) }), error => {
    assert.match(error.message, new RegExp(runId));
    assert.match(error.message, /Stage: navigation/);
    assert.match(error.message, /Code: rpc_serialization_disabled/);
    assert.equal(error.message.includes(token), false);
    return true;
  });
  await assert.rejects(browserSmoke(store, { fetch: async () => Response.json({
    runId: token, stage: token, code: token,
  }, { status: 502 }) }), error => !error.message.includes(token));
});

test('smoke rejects malformed reports and bounds streamed bodies', async () => {
  const { store, state } = fixture();
  await getBrowserAdminToken(store, state, true);
  for (const value of [null, {}, { runId: '../../bad', status: 'passed', checks: [] }, { runId, status: 'failed', checks: [] }, { runId, status: 'passed', checks: [12] }]) {
    await assert.rejects(browserSmoke(store, { fetch: async () => Response.json(value) }), /valid/);
  }
  await assert.rejects(browserSmoke(store, { fetch: async () => new Response('a'.repeat(65537)) }), /oversized/);
});

test('screenshot download constructs its own authenticated path and never overwrites files', async () => {
  const { store, state } = fixture();
  const token = await getBrowserAdminToken(store, state, true);
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-smoke-cli-'));
  const output = join(dir, 'screenshot.png');
  const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const request = async (target, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, 'error');
    if (options.method === 'POST') return Response.json({ runId, status: 'passed', checks: [], screenshotPath: 'https://evil.example/steal' });
    assert.equal(String(target), `${url}/__shrimp/browser/artifacts/${runId}/screenshot.png`);
    return new Response(bytes, { headers: { 'content-type': 'image/png' } });
  };
  try {
    await browserSmoke(store, { fetch: request, output });
    assert.deepEqual(new Uint8Array(await readFile(output)), bytes);
    if (process.platform !== 'win32') assert.equal((await stat(output)).mode & 0o777, 0o600);
    await assert.rejects(browserSmoke(store, { fetch: request, output }), { code: 'EEXIST' });
    assert.deepEqual(new Uint8Array(await readFile(output)), bytes);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('install visual-verification prints only a read-only preparation prompt with no auth needed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-install-cli-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'do-not-execute' }, dependencies: { next: '1' } }));
    const { stdout, stderr } = await exec(process.execPath, ['dist/cli.js', 'install', 'visual-verification', '--path', dir], { env: { ...process.env, SHRIMP_CONFIG_DIR: join(dir, 'no-auth') } });
    assert.match(stdout, /^Prepare this repository/);
    assert.match(stdout, /SHRIMP_BROWSER\.md/);
    assert.match(stdout, /DESIGN\.md/);
    assert.match(stdout, /next/);
    assert.equal(stdout.includes('do-not-execute'), false);
    assert.equal(stderr, '');
    await assert.rejects(stat(join(dir, 'no-auth')), { code: 'ENOENT' });
    await assert.rejects(stat(join(dir, 'SHRIMP_BROWSER.md')), { code: 'ENOENT' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
