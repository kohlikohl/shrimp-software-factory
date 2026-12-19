import type { Env } from './types.js';
import { browserFailureCode, type BrowserStage } from '../browser-diagnostics.js';
interface BrowserRoute {
  request(): { url(): string; method(): string };
  abort(): Promise<void>;
  continue(options: { headers: Record<string, string> }): Promise<void>;
}
interface BrowserLocator {
  filter(options: { hasText: string }): BrowserLocator;
  waitFor(): Promise<void>;
  click(): Promise<void>;
}
interface Browser {
  sessionId(): string;
  close(): Promise<void>;
  newContext(options: { serviceWorkers: 'block'; acceptDownloads: boolean }): Promise<{
    route(pattern: string, handler: (route: BrowserRoute) => Promise<void>): Promise<void>;
    newPage(): Promise<{
      setDefaultTimeout(timeout: number): void;
      goto(url: string, options: { waitUntil: 'networkidle'; timeout: number }): Promise<unknown>;
      title(): Promise<string>;
      locator(selector: string): BrowserLocator;
      screenshot(options: { type: 'png'; fullPage: boolean; timeout: number }): Promise<Uint8Array>;
    }>;
  }>;
}

const ROOT = '/__shrimp/browser';
const PREVIEW = '/__shrimp/preview/';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const BUDGET = 110_000;
const RETENTION = 7 * 24 * 60 * 60_000;
const RESPONSE_LIMIT = 256 * 1024;
const SCREENSHOT_LIMIT = 5 * 1024 * 1024;
const ASSETS = new Set(['', 'app.js', 'data.json', 'style.css']);
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
interface BrowserRow {
  run_id: string; sandbox_id: string; status: string; cleanup_pending: number;
  preview_digest: string | null; preview_expires_at: number; browser_session_id: string | null;
  artifact_expires_at: number; launch_started: number; preview_inflight: number;
}
export interface BrowserSandbox {
  writeFile(path: string, content: string): Promise<unknown>;
  startProcess(command: string): Promise<{ waitForPort(port: number, options?: { timeout?: number }): Promise<unknown> }>;
  containerFetch(request: Request, port: number): Promise<Response>;
  destroy(): Promise<unknown>;
}
export interface BrowserServices {
  sandbox?: (env: Env, id: string) => Promise<BrowserSandbox>;
  launch?: (env: Env, hostname: string) => Promise<Browser>;
  now?: () => number;
  budgetMs?: number;
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
async function digest(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');
}
async function admin(request: Request, env: Env): Promise<boolean> {
  const value = request.headers.get('authorization');
  return !!env.BROWSER_ADMIN_TOKEN && !!value && await digest(value) === await digest(`Bearer ${env.BROWSER_ADMIN_TOKEN}`);
}
async function sandbox(env: Env, id: string): Promise<BrowserSandbox> {
  const { getSandbox } = await import('@cloudflare/sandbox');
  return getSandbox(env.SANDBOX, id, { normalizeId: true });
}
async function launch(env: Env, hostname: string): Promise<Browser> {
  const playwright = await import('@cloudflare/playwright');
  return playwright.launch(env.BROWSER!, { keep_alive: 10_000, guardrails: { allowedDomains: [hostname] } });
}
async function bounded(response: Response, max: number): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > max) { await response.body?.cancel(); throw new Error('size'); }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > max) throw new Error('size');
      chunks.push(part.value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

// Deliberately ONLY a built-in trusted fixture. No repository code, URL, shell,
// port, or executable configuration is accepted from a request.
const FIXTURE = `const http = require('node:http');
const files = {
 '/': ['text/html', '<!doctype html><html><head><title>Shrimp browser fixture</title><link rel="stylesheet" href="./style.css"></head><body><button id="action">Click</button><p id="result">Waiting</p><p id="asset">Loading</p><script src="./app.js"></script></body></html>'],
 '/style.css': ['text/css', 'body { font-family: sans-serif; }'],
 '/app.js': ['text/javascript', 'document.querySelector("#action").onclick = () => { document.querySelector("#result").textContent = "Clicked"; }; fetch("./data.json").then(r => r.json()).then(d => { document.querySelector("#asset").textContent = d.message; });'],
 '/data.json': ['application/json', '{"message":"Asset loaded"}']
};
http.createServer((req, res) => { const f = files[req.url]; if (req.method !== 'GET' || !f) { res.writeHead(404); res.end(); return; } res.writeHead(200, {'content-type': f[0]}); res.end(f[1]); }).listen(8080, '0.0.0.0');`;

async function preview(request: Request, env: Env, services: BrowserServices): Promise<Response> {
  const url = new URL(request.url);
  const match = url.pathname.match(new RegExp(`^${PREVIEW}(${UUID})/(.*)$`));
  if (!match || !ASSETS.has(match[2]) || url.search) return json({ error: 'not_found' }, 404);
  if (request.method !== 'GET' || request.headers.has('upgrade')) return json({ error: 'method_not_allowed' }, 405);
  const token = request.headers.get('authorization');
  if (!token?.startsWith('Bearer ')) return json({ error: 'unauthorized' }, 401);
  const now = (services.now ?? Date.now)();
  const row = await env.DB.prepare('SELECT * FROM browser_runs WHERE run_id = ?').bind(match[1]).first<BrowserRow>();
  if (!row || row.status !== 'running' || row.preview_expires_at <= now || !row.preview_digest || await digest(token.slice(7)) !== row.preview_digest) return json({ error: 'unauthorized' }, 401);
  // Atomic pessimistic reservation, not Content-Length accounting. At most 32
  // requests and 8 MiB total response bytes can be admitted for this run.
  const reservation = await env.DB.prepare(`UPDATE browser_runs SET preview_requests = preview_requests + 1, preview_inflight = preview_inflight + 1, preview_bytes_reserved = preview_bytes_reserved + ?
    WHERE run_id = ? AND status = 'running' AND preview_digest IS NOT NULL AND preview_expires_at > ?
    AND preview_requests < 32 AND preview_bytes_reserved + ? <= 8388608`)
    .bind(RESPONSE_LIMIT, row.run_id, now, RESPONSE_LIMIT).run();
  if (!reservation.meta.changes) return json({ error: 'preview_limit' }, 429);
  try {
    const box = await (services.sandbox ?? sandbox)(env, row.sandbox_id);
    const active = await env.DB.prepare('SELECT * FROM browser_runs WHERE run_id = ?').bind(row.run_id).first<BrowserRow>();
    const remaining = row.preview_expires_at - (services.now ?? Date.now)();
    if (!active?.preview_digest || active.status !== 'running' || remaining <= 0) return json({ error: 'unauthorized' }, 401);
    // Port 3000 belongs to Sandbox's control server, never the application.
    // No credentials, infrastructure headers, or caller-selected destination pass.
    const response = await box.containerFetch(new Request(`http://localhost:8080/${match[2]}`, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(remaining),
    }), 8080);
    if (response.status !== 200) { await response.body?.cancel(); return json({ error: 'preview_unavailable' }, 502); }
    const body = await bounded(response, RESPONSE_LIMIT);
    const current = await env.DB.prepare('SELECT * FROM browser_runs WHERE run_id = ?').bind(row.run_id).first<BrowserRow>();
    if (!current?.preview_digest || current.status !== 'running' || current.preview_expires_at <= (services.now ?? Date.now)()) return json({ error: 'unauthorized' }, 401);
    return new Response(new Uint8Array(body), { headers: {
      'content-type': response.headers.get('content-type') ?? 'application/octet-stream',
      'cache-control': 'no-store', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    } });
  } finally {
    // Cleanup must not destroy/release a Sandbox while a forwarding RPC can
    // still auto-start it. If this request is terminated, keep debt fail-closed.
    await env.DB.prepare('UPDATE browser_runs SET preview_inflight = MAX(0, preview_inflight - 1) WHERE run_id = ?').bind(row.run_id).run();
  }
}

async function clean(env: Env, row: BrowserRow, services: BrowserServices, handle?: Browser, box?: BrowserSandbox): Promise<void> {
  let okay = true;
  let revoked = false;
  // Revoke before draining: this fences all subsequent preview reservations.
  try { await env.DB.prepare("UPDATE browser_runs SET preview_digest = NULL, status = CASE WHEN status = 'running' THEN 'failed' ELSE status END WHERE run_id = ?").bind(row.run_id).run(); revoked = true; } catch { okay = false; }
  try {
    if (handle) await handle.close(); // original launch handle, never context.browser()
    else if (row.browser_session_id) {
      if (!env.BROWSER) throw new Error('binding');
      // Expired/already-closed sessions need no close call (which can return 404).
      if (await env.BROWSER.getSession(row.browser_session_id) !== null) {
        const result = await env.BROWSER.closeSession(row.browser_session_id);
        // An acknowledgement of "closing" is not proof of termination.
        if (result.status !== 'closed' && await env.BROWSER.getSession(row.browser_session_id) !== null) okay = false;
      }
    } else if (row.launch_started) {
      // An interrupted launch has no safely addressable session. Never relaunch
      // or assume keep_alive proves termination: retain debt for reconciliation.
      okay = false;
    }
  } catch { okay = false; }
  let drained = false;
  if (revoked) {
    try {
      const current = await env.DB.prepare('SELECT preview_inflight FROM browser_runs WHERE run_id = ?').bind(row.run_id).first<{ preview_inflight: number }>();
      drained = current?.preview_inflight === 0;
    } catch { /* Leave cleanup debt if outstanding requests cannot be proven drained. */ }
  }
  if (!drained) okay = false;
  else {
    try { await (box ?? await (services.sandbox ?? sandbox)(env, row.sandbox_id)).destroy(); } catch { okay = false; }
  }
  if (okay) await env.DB.prepare('UPDATE browser_runs SET cleanup_pending = 0 WHERE run_id = ? AND preview_inflight = 0').bind(row.run_id).run();
}

async function smoke(request: Request, env: Env, services: BrowserServices): Promise<Response> {
  if (!await admin(request, env)) return json({ error: 'unauthorized' }, 401);
  // Even benign-looking input is disallowed in this fixed fixture slice.
  if (new URL(request.url).search) return json({ error: 'body_not_allowed' }, 400);
  // Some HTTP runtimes represent an empty POST as a non-null empty stream.
  // Reject bytes, not the mere existence of that stream.
  if (request.body) {
    try { await bounded(new Response(request.body), 0); }
    catch { return json({ error: 'body_not_allowed' }, 400); }
  }
  if (!env.BROWSER || !env.ARTIFACTS) return json({ error: 'browser_not_configured' }, 503);
  const now = services.now ?? Date.now;
  const runId = crypto.randomUUID();
  const start = now();
  const deadline = start + Math.min(BUDGET, Math.max(1, services.budgetMs ?? BUDGET));
  const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const row: BrowserRow = { run_id: runId, sandbox_id: `browser-${runId}`, status: 'running', cleanup_pending: 1,
    preview_digest: await digest(token), preview_expires_at: deadline, browser_session_id: null, artifact_expires_at: start + RETENTION, launch_started: 0, preview_inflight: 0 };
  const slot = await env.DB.prepare(`INSERT INTO browser_runs (run_id, sandbox_id, status, preview_digest, preview_expires_at, created_at, artifact_expires_at)
    SELECT ?, ?, 'running', ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM browser_runs WHERE status = 'running' OR cleanup_pending = 1)`)
    .bind(runId, row.sandbox_id, row.preview_digest, deadline, start, row.artifact_expires_at).run();
  if (!slot.meta.changes) return json({ error: 'browser_busy' }, 409);
  let cancelled = false;
  let handle: Browser | undefined;
  let box: BrowserSandbox | undefined;
  let stage: BrowserStage = 'sandbox';
  const check = () => { if (cancelled || now() >= deadline) throw new Error('deadline'); };
  const work = async (): Promise<Response> => {
    try {
      check();
      box = await (services.sandbox ?? sandbox)(env, row.sandbox_id); check();
      stage = 'fixture_write';
      await box.writeFile('/tmp/shrimp-browser-fixture.cjs', FIXTURE); check();
      stage = 'fixture_start';
      const process = await box.startProcess('node /tmp/shrimp-browser-fixture.cjs'); check();
      stage = 'fixture_ready';
      await process.waitForPort(8080, { timeout: Math.max(1, deadline - now()) }); check();
      stage = 'browser_launch';
      row.launch_started = 1;
      await env.DB.prepare('UPDATE browser_runs SET launch_started = 1 WHERE run_id = ?').bind(runId).run(); check();
      const origin = new URL(request.url).origin;
      handle = await (services.launch ?? launch)(env, new URL(origin).hostname);
      // Save identity before any other browser operation, even after cancellation.
      row.browser_session_id = handle.sessionId();
      await env.DB.prepare('UPDATE browser_runs SET browser_session_id = ? WHERE run_id = ?').bind(row.browser_session_id, runId).run(); check();
      stage = 'browser_context';
      const context = await handle.newContext({ serviceWorkers: 'block', acceptDownloads: false }); check();
      stage = 'browser_routing';
      const prefix = `${PREVIEW}${runId}/`;
      await context.route('**/*', async route => {
        const target = new URL(route.request().url());
        if (cancelled || now() >= deadline || target.origin !== origin || !target.pathname.startsWith(prefix) || route.request().method() !== 'GET' || !ASSETS.has(target.pathname.slice(prefix.length)) || target.search) {
          await route.abort(); return;
        }
        // Continue through the managed browser's own network stack, rather than
        // fetching in the controller and fulfilling a synthetic browser response.
        // Header overrides can survive redirects: this is safe ONLY because our
        // fixed preview endpoint never redirects and rejects upstream non-200s.
        // Do not generalize this route to arbitrary applications or destinations.
        try { await route.continue({ headers: { authorization: `Bearer ${token}` } }); }
        catch { await route.abort().catch(() => {}); }
      }); check();
      stage = 'browser_page';
      const page = await context.newPage(); check();
      page.setDefaultTimeout(Math.max(1, deadline - now()));
      stage = 'navigation';
      await page.goto(`${origin}${prefix}`, { waitUntil: 'networkidle', timeout: Math.max(1, deadline - now()) }); check();
      stage = 'title_check';
      if (await page.title() !== 'Shrimp browser fixture') throw new Error('title'); check();
      stage = 'asset_check';
      await page.locator('#asset').filter({ hasText: 'Asset loaded' }).waitFor(); check();
      stage = 'interaction_check';
      await page.locator('#action').click(); check();
      await page.locator('#result').filter({ hasText: 'Clicked' }).waitFor(); check();
      stage = 'screenshot';
      const screenshot = await page.screenshot({ type: 'png', fullPage: false, timeout: Math.max(1, deadline - now()) }); check();
      if (screenshot.byteLength > SCREENSHOT_LIMIT) throw new Error('size');
      const checks = ['title', 'relative_assets', 'asset_fetch', 'button_javascript'];
      const screenshotPath = `${ROOT}/artifacts/${runId}/screenshot.png`;
      const reportPath = `${ROOT}/artifacts/${runId}/report.json`;
      const report = { runId, status: 'passed', checks, screenshotPath, reportPath };
      stage = 'artifact_screenshot';
      await env.ARTIFACTS!.put(`browser/${runId}/screenshot.png`, new Uint8Array(screenshot), { httpMetadata: { contentType: 'image/png' } }); check();
      stage = 'artifact_report';
      await env.ARTIFACTS!.put(`browser/${runId}/report.json`, JSON.stringify(report), { httpMetadata: { contentType: 'application/json' } }); check();
      stage = 'report';
      await env.DB.prepare("UPDATE browser_runs SET status = 'passed', preview_digest = NULL WHERE run_id = ? AND status = 'running'").bind(runId).run(); check();
      row.status = 'passed';
      return json(report);
    } catch (error) {
      row.status = 'failed';
      const failure = { runId, status: 'failed', error: 'browser_smoke_failed', stage, code: browserFailureCode(error) };
      console.warn(JSON.stringify({ service: 'shrimp-factory', event: 'browser_smoke_failed', ...failure }));
      await env.DB.prepare("UPDATE browser_runs SET status = 'failed', preview_digest = NULL WHERE run_id = ?").bind(runId).run();
      return json(failure, 502);
    } finally { await clean(env, row, services, handle, box); }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Direct request spike: disconnects/Worker termination can interrupt finally;
  // durable identity + scheduled recovery are the backstop. Deadline guards are
  // not a provider monetary cap. Never retry an ambiguous browser launch.
  const timeout = new Promise<Response>(resolve => {
    timer = setTimeout(() => {
      cancelled = true;
      // Do not release cleanup debt while an allocation might still resolve.
      void env.DB.prepare("UPDATE browser_runs SET status = 'failed', preview_digest = NULL WHERE run_id = ?").bind(runId).run().catch(() => {});
      void handle?.close().catch(() => {});
      // Sandbox destruction must go through clean(), which drains preview RPCs.
      resolve(json({ runId, status: 'failed', error: 'browser_smoke_timeout', stage, code: 'timeout' }, 504));
    }, Math.max(1, deadline - now()));
  });
  try { return await Promise.race([work(), timeout]); }
  finally { if (timer) clearTimeout(timer); }
}

export async function recoverBrowsers(env: Env, services: BrowserServices = {}): Promise<void> {
  const rows = await env.DB.prepare(`SELECT * FROM browser_runs WHERE (status = 'running' AND preview_expires_at <= ?) OR (status != 'running' AND cleanup_pending = 1) LIMIT 100`)
    .bind((services.now ?? Date.now)()).all<BrowserRow>();
  await Promise.allSettled(rows.results.map(row => clean(env, row, services)));
}

export async function browserRequest(request: Request, env: Env, services: BrowserServices = {}): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!path.startsWith(`${ROOT}/`) && !path.startsWith(PREVIEW)) return null;
  try {
    if (path.startsWith(PREVIEW)) return await preview(request, env, services);
    if (path === `${ROOT}/smoke` && request.method === 'POST') return await smoke(request, env, services);
    if (!await admin(request, env)) return json({ error: 'unauthorized' }, 401);
    const artifact = path.match(new RegExp(`^${ROOT}/artifacts/(${UUID})/(screenshot\\.png|report\\.json)$`));
    if (!artifact || request.method !== 'GET' || new URL(request.url).search) return json({ error: 'not_found' }, 404);
    const row = await env.DB.prepare('SELECT * FROM browser_runs WHERE run_id = ?').bind(artifact[1]).first<BrowserRow>();
    if (!row || row.status !== 'passed' || row.artifact_expires_at <= (services.now ?? Date.now)()) return json({ error: 'not_found' }, 404);
    const object = await env.ARTIFACTS?.get(`browser/${row.run_id}/${artifact[2]}`);
    if (!object) return json({ error: 'not_found' }, 404);
    const body = await bounded(new Response(object.body), artifact[2] === 'screenshot.png' ? SCREENSHOT_LIMIT : 16_384);
    return new Response(new Uint8Array(body), { headers: { 'content-type': artifact[2] === 'screenshot.png' ? 'image/png' : 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  } catch (error) {
    const code = browserFailureCode(error);
    console.warn(JSON.stringify({ service: 'shrimp-factory', event: 'browser_request_failed', code }));
    return json({ error: 'browser_unavailable', code }, 503);
  }
}
