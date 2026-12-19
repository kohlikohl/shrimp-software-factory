import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { browserRequest, recoverBrowsers } from '../dist/runtime/browser.js';

const ORIGIN = 'https://factory.example.workers.dev';
const ADMIN = 'admin-secret';
const request = (path, method = 'GET', token = ADMIN, options = {}) => new Request(`${ORIGIN}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, ...options });
const sha = async value => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))).toString('hex');

test('private built-in browser smoke (mock browser/Sandbox, real D1 and R2)', { timeout: 60000 }, async t => {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default { fetch() { return new Response("ok") } }', compatibilityDate: '2026-04-01', d1Databases: ['DB'], r2Buckets: ['ARTIFACTS'] }));
  t.after(() => mf.dispose());
  const DB = await mf.getD1Database('DB');
  const ARTIFACTS = await mf.getR2Bucket('ARTIFACTS');
  const sql = (await readFile(new URL('../src/runtime/migrations/0004_browser.sql', import.meta.url), 'utf8')).replace(/--[^\n]*/g, '');
  await DB.batch(sql.split(';').map(s => s.trim()).filter(Boolean).map(s => DB.prepare(s)));
  let current = 1_000_000;
  let env, services, calls, routeHandler, failDestroy, screenshotSize, failTitle, delayLaunch, token, gotoUrl;
  async function reset() {
    await DB.prepare('DELETE FROM browser_runs').run();
    current = 1_000_000; failDestroy = false; screenshotSize = 100; failTitle = false; delayLaunch = null;
    calls = []; token = null;
    env = { DB, ARTIFACTS, BROWSER_ADMIN_TOKEN: ADMIN, BROWSER: { getSession: async id => ({ sessionId: id }), closeSession: async id => { calls.push(['recover-close', id]); return { status: 'closed' }; } } };
    const box = {
      writeFile: async (path, source) => { calls.push(['write', path]); assert.match(source, /fetch\("\.\/data.json"\)/); assert.match(source, /listen\(8080,/); assert.doesNotMatch(source, /admin-secret/); },
      startProcess: async command => { calls.push(['process', command]); return { waitForPort: async port => calls.push(['port', port]) }; },
      containerFetch: async (req, port) => { calls.push(['fetch', req, port]); return new Response('asset', { headers: { 'content-type': 'text/javascript' } }); },
      destroy: async () => { calls.push(['destroy']); if (failDestroy) throw new Error('PRIVATE'); },
    };
    const locator = { filter() { return this; }, waitFor: async () => {}, click: async () => calls.push(['click']) };
    const browser = {
      sessionId: () => 'session-1', close: async () => calls.push(['close']),
      newContext: async options => { assert.equal(options.serviceWorkers, 'block'); return {
        route: async (_pattern, handler) => { routeHandler = handler; },
        newPage: async () => ({ setDefaultTimeout() {}, goto: async url => {
          gotoUrl = url;
          for (const target of [url, `${url}app.js`, 'https://evil.example/x', `${ORIGIN}/__shrimp/preview/other/`, `${url}../other/`]) {
            let aborted = false; let fetched = false;
            await routeHandler({ request: () => ({ url: () => target, method: () => 'GET' }), abort: async () => { aborted = true; },
              continue: async options => { fetched = true; token = options.headers.authorization.slice(7); assert.notEqual(token, ADMIN);
                const response = await browserRequest(new Request(target, { headers: options.headers }), env, services);
                assert.equal(response.status, 200); } });
            if (new URL(target).origin !== ORIGIN || !new URL(target).pathname.startsWith(new URL(url).pathname)) { assert.equal(aborted, true); assert.equal(fetched, false); }
          }
        }, title: async () => failTitle ? 'wrong' : 'Shrimp browser fixture', locator: () => locator, screenshot: async () => new Uint8Array(screenshotSize) }),
      }; },
    };
    services = { now: () => current, sandbox: async (_env, id) => { calls.push(['sandbox', id]); return box; }, launch: async () => { calls.push(['launch']); if (delayLaunch) await delayLaunch; return browser; } };
  }
  async function previewRow({ expires = current + 1000, status = 'running', digest = true } = {}) {
    const id = crypto.randomUUID();
    await DB.prepare(`INSERT INTO browser_runs(run_id,sandbox_id,status,preview_digest,preview_expires_at,created_at,artifact_expires_at) VALUES(?,?,?,?,?,?,?)`)
      .bind(id, `browser-${id}`, status, digest ? await sha('preview-secret') : null, expires, current, current + 10000).run();
    return id;
  }
  await t.test('authentication precedes allocation; body and URL controls refused', async () => {
    await reset();
    for (const auth of [null, 'wrong']) assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST', auth), env, services)).status, 401);
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST', ADMIN, { body: '{"url":"https://evil"}' }), env, services)).status, 400);
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke?port=22', 'POST'), env, services)).status, 400);
    assert.equal(calls.length, 0);
    assert.equal(await browserRequest(request('/health'), env, services), null);
  });
  await t.test('an empty streamed POST is accepted without permitting request payload bytes', async () => {
    await reset();
    const body = new ReadableStream({ start(controller) { controller.close(); } });
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST', ADMIN, { body, duplex: 'half' }), env, services)).status, 200);
  });
  await t.test('success uses run-scoped credentials, fixed port, private bounded artifacts and cleanup', async () => {
    await reset();
    const result = await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services);
    assert.equal(result.status, 200);
    const report = await result.json();
    assert.equal(report.status, 'passed'); assert.equal(report.checks.length, 4);
    assert.match(gotoUrl, new RegExp(`/__shrimp/preview/${report.runId}/$`));
    assert.equal(calls.filter(c => c[0] === 'launch').length, 1);
    assert.ok(calls.some(c => c[0] === 'port' && c[1] === 8080));
    for (const [, req, port] of calls.filter(c => c[0] === 'fetch')) { assert.equal(port, 8080); assert.equal(new URL(req.url).origin, 'http://localhost:8080'); assert.deepEqual([...req.headers], []); }
    assert.ok(calls.some(c => c[0] === 'close')); assert.ok(calls.some(c => c[0] === 'destroy'));
    const row = await DB.prepare('SELECT * FROM browser_runs WHERE run_id = ?').bind(report.runId).first();
    assert.equal(row.preview_digest, null); assert.equal(row.cleanup_pending, 0); assert.equal(row.browser_session_id, 'session-1');
    assert.equal((await browserRequest(request(report.screenshotPath, 'GET', null), env, services)).status, 401);
    assert.equal((await browserRequest(request(report.screenshotPath), env, services)).status, 200);
    assert.deepEqual(await (await browserRequest(request(report.reportPath), env, services)).json(), report);
    assert.equal((await browserRequest(new Request(gotoUrl, { headers: { authorization: `Bearer ${token}` } }), env, services)).status, 401);
    current += 7 * 86400000;
    assert.equal((await browserRequest(request(report.reportPath), env, services)).status, 404);
  });
  await t.test('preview exact scope, method, expiry, revocation, no cookies/header forwarding, atomic quota', async () => {
    await reset();
    const id = await previewRow();
    const base = `/__shrimp/preview/${id}/`;
    assert.equal((await browserRequest(request(`${base}app.js`, 'GET', 'preview-secret', { headers: { authorization: 'Bearer preview-secret', cookie: 'private', 'cf-connecting-ip': 'private' } }), env, services)).status, 200);
    assert.deepEqual([...calls.find(c => c[0] === 'fetch')[1].headers], []);
    for (const path of [`${base}bad`, `${base}app.js?url=x`, `/__shrimp/preview/${id}extra/app.js`]) assert.equal((await browserRequest(request(path, 'GET', 'preview-secret'), env, services)).status, 404);
    assert.equal((await browserRequest(request(base, 'POST', 'preview-secret'), env, services)).status, 405);
    assert.equal((await browserRequest(request(base, 'GET', 'preview-secret', { headers: { authorization: 'Bearer preview-secret', upgrade: 'websocket' } }), env, services)).status, 405);
    assert.equal((await browserRequest(request(base), env, services)).status, 401);
    await DB.prepare('UPDATE browser_runs SET preview_requests = 31').run();
    const results = await Promise.all([1, 2].map(() => browserRequest(request(base, 'GET', 'preview-secret'), env, services)));
    assert.deepEqual(results.map(r => r.status).sort(), [200, 429]);
    current += 1001;
    assert.equal((await browserRequest(request(base, 'GET', 'preview-secret'), env, services)).status, 401);
  });
  await t.test('failed checks and oversized screenshots clean resources; cleanup debt holds deployment-wide slot', async () => {
    await reset(); failTitle = true; failDestroy = true;
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services)).status, 502);
    const row = await DB.prepare('SELECT * FROM browser_runs').first();
    assert.equal(row.cleanup_pending, 1); assert.equal(row.preview_digest, null); assert.equal(row.status, 'failed');
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services)).status, 409);
    failDestroy = false;
    await recoverBrowsers(env, services);
    assert.equal((await DB.prepare('SELECT cleanup_pending FROM browser_runs').first()).cleanup_pending, 0);
    assert.ok(calls.some(c => c[0] === 'recover-close' && c[1] === 'session-1'));
    await reset(); screenshotSize = 5 * 1024 * 1024 + 1;
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services)).status, 502);
    assert.equal((await DB.prepare('SELECT status FROM browser_runs').first()).status, 'failed');
  });
  await t.test('failed smoke reports its exact fixed stage without exposing error messages', async () => {
    await reset();
    services.launch = async () => { throw new Error(`AbortSignal serialization is not enabled. ${ADMIN}`); };
    const response = await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services);
    assert.equal(response.status, 502);
    const report = await response.json();
    assert.equal(report.stage, 'browser_launch');
    assert.equal(report.code, 'rpc_serialization_disabled');
    assert.match(report.runId, /^[a-f0-9-]{36}$/);
    assert.equal(JSON.stringify(report).includes(ADMIN), false);
  });
  await t.test('preview RPC errors return safe codes and still drain forwarding reservations', async () => {
    await reset(); const id = await previewRow();
    const box = await services.sandbox(env, `browser-${id}`);
    box.containerFetch = async () => { throw new Error(`AbortSignal serialization is not enabled. ${ADMIN}`); };
    const response = await browserRequest(request(`/__shrimp/preview/${id}/`, 'GET', 'preview-secret'), env, services);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'browser_unavailable', code: 'rpc_serialization_disabled' });
    assert.equal((await DB.prepare('SELECT preview_inflight FROM browser_runs').first()).preview_inflight, 0);
  });
  await t.test('atomic deployment-wide slot refuses a concurrent smoke', async () => {
    await reset();
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const original = services.launch;
    services.launch = async (...args) => { started(); await gate; return original(...args); };
    const first = browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services);
    await ready;
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services)).status, 409);
    release();
    assert.equal((await first).status, 200);
    assert.equal(calls.filter(c => c[0] === 'launch').length, 1);
  });
  await t.test('artifact downloads reject oversized stored content and unknown files', async () => {
    await reset(); const id = await previewRow({ status: 'passed' });
    await ARTIFACTS.put(`browser/${id}/report.json`, 'x'.repeat(16385));
    assert.equal((await browserRequest(request(`/__shrimp/browser/artifacts/${id}/report.json`), env, services)).status, 503);
    assert.equal((await browserRequest(request(`/__shrimp/browser/artifacts/${id}/anything`), env, services)).status, 404);
  });
  await t.test('cleanup fences and drains admitted preview RPCs before destroying the Sandbox', async () => {
    await reset(); const id = await previewRow();
    const box = await services.sandbox(env, `browser-${id}`);
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    box.containerFetch = async req => { assert.equal(req.signal.aborted, false); started(); await gate; return new Response('asset'); };
    const pending = browserRequest(request(`/__shrimp/preview/${id}/`, 'GET', 'preview-secret'), env, services);
    await ready;
    assert.equal((await DB.prepare('SELECT preview_inflight FROM browser_runs').first()).preview_inflight, 1);
    current += 1001;
    await recoverBrowsers(env, services);
    assert.equal(calls.some(c => c[0] === 'destroy'), false);
    assert.equal((await DB.prepare('SELECT cleanup_pending FROM browser_runs').first()).cleanup_pending, 1);
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services)).status, 409);
    release();
    assert.equal((await pending).status, 401);
    assert.equal((await DB.prepare('SELECT preview_inflight FROM browser_runs').first()).preview_inflight, 0);
    await recoverBrowsers(env, services);
    assert.equal(calls.filter(c => c[0] === 'destroy').length, 1);
    assert.equal((await DB.prepare('SELECT cleanup_pending FROM browser_runs').first()).cleanup_pending, 0);
  });
  await t.test('provider closing acknowledgement retains admission until closure is confirmed', async () => {
    await reset(); const id = await previewRow({ expires: current - 1 });
    await DB.prepare('UPDATE browser_runs SET browser_session_id = ? WHERE run_id = ?').bind('closing-session', id).run();
    env.BROWSER.closeSession = async () => ({ status: 'closing' });
    env.BROWSER.getSession = async () => ({ sessionId: 'closing-session' });
    await recoverBrowsers(env, services);
    assert.equal((await DB.prepare('SELECT cleanup_pending FROM browser_runs').first()).cleanup_pending, 1);
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services)).status, 409);
    env.BROWSER.getSession = async () => null;
    await recoverBrowsers(env, services);
    assert.equal((await DB.prepare('SELECT cleanup_pending FROM browser_runs').first()).cleanup_pending, 0);
  });
  await t.test('already absent browser is cleaned without a provider close request', async () => {
    await reset(); const id = await previewRow({ expires: current - 1 });
    await DB.prepare('UPDATE browser_runs SET browser_session_id = ? WHERE run_id = ?').bind('absent-session', id).run();
    env.BROWSER.getSession = async () => null;
    env.BROWSER.closeSession = async () => { assert.fail('must not close an absent session'); };
    await recoverBrowsers(env, services);
    assert.equal((await DB.prepare('SELECT cleanup_pending FROM browser_runs').first()).cleanup_pending, 0);
  });
  await t.test('ambiguous interrupted launch retains cleanup debt and is not retried', async () => {
    await reset(); await previewRow({ expires: current - 1 });
    await DB.prepare('UPDATE browser_runs SET launch_started = 1').run();
    await recoverBrowsers(env, services);
    assert.equal((await DB.prepare('SELECT cleanup_pending FROM browser_runs').first()).cleanup_pending, 1);
    assert.equal((await browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services)).status, 409);
    assert.equal(calls.filter(c => c[0] === 'launch').length, 0);
  });
  await t.test('actual streamed preview bytes bounded independent of declared length; redirects refused', async () => {
    await reset(); const id = await previewRow();
    const box = await services.sandbox(env, `browser-${id}`);
    box.containerFetch = async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(256 * 1024 + 1)); c.close(); } }), { headers: { 'content-length': '1' } });
    assert.equal((await browserRequest(request(`/__shrimp/preview/${id}/`, 'GET', 'preview-secret'), env, services)).status, 503);
    box.containerFetch = async () => Response.redirect('https://evil.example');
    assert.equal((await browserRequest(request(`/__shrimp/preview/${id}/`, 'GET', 'preview-secret'), env, services)).status, 502);
  });
  await t.test('expired running row revoked and both resources recovered; live row untouched', async () => {
    await reset(); const expired = await previewRow({ expires: current - 1 }); const live = await previewRow();
    await DB.prepare('UPDATE browser_runs SET browser_session_id = ? WHERE run_id = ?').bind('old-session', expired).run();
    await recoverBrowsers(env, services);
    const old = await DB.prepare('SELECT * FROM browser_runs WHERE run_id = ?').bind(expired).first();
    assert.equal(old.status, 'failed'); assert.equal(old.preview_digest, null); assert.equal(old.cleanup_pending, 0);
    assert.equal((await DB.prepare('SELECT status FROM browser_runs WHERE run_id = ?').bind(live).first()).status, 'running');
    assert.ok(calls.some(c => c[0] === 'recover-close' && c[1] === 'old-session'));
  });
  await t.test('timeout closes late original handle and prevents subsequent browser allocation/operations', async () => {
    await reset(); let release; delayLaunch = new Promise(resolve => { release = resolve; }); services.budgetMs = 100;
    const pending = browserRequest(request('/__shrimp/browser/smoke', 'POST'), env, services);
    const result = await pending;
    assert.equal(result.status, 504);
    assert.equal((await DB.prepare('SELECT launch_started FROM browser_runs').first()).launch_started, 1);
    release();
    // Let the late allocation continuation and its durable cleanup settle.
    for (let i = 0; i < 50; i++) {
      if ((await DB.prepare('SELECT cleanup_pending FROM browser_runs').first()).cleanup_pending === 0) break;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(calls.some(c => c[0] === 'close'));
    assert.equal(calls.filter(c => c[0] === 'launch').length, 1);
    assert.equal((await DB.prepare('SELECT status FROM browser_runs').first()).status, 'failed');
  });
});
