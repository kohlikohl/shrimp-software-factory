import { open } from 'node:fs/promises';
import type { CredentialStore } from './storage.js';
import { getBrowserAdminToken, type Deployment } from './init/state.js';
import { BROWSER_STAGES, BROWSER_FAILURE_CODES } from './browser-diagnostics.js';

const MAX_REPORT_BYTES = 64 * 1024;
const MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024;
const RUN_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export interface BrowserSmokeResult { runId: string; status: 'passed'; checks: string[]; screenshotPath?: string; reportPath?: string }
export interface BrowserSmokeOptions { fetch?: typeof fetch; output?: string }

async function boundedBody(response: Response, limit: number): Promise<Uint8Array> {
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); throw new Error('Browser response exceeded its size limit.'); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Browser service returned an empty response.');
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    length += part.value.byteLength;
    if (length > limit) { await reader.cancel(); throw new Error('Browser response exceeded its size limit.'); }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Operates only on an initialized, locally bound deployment. Never creates cloud resources. */
export async function browserSmoke(store: CredentialStore, options: BrowserSmokeOptions = {}): Promise<BrowserSmokeResult> {
  const accountId = (await store.get('cloudflare'))?.config?.accountId;
  if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(accountId)) throw new Error('Run shrimp init to select an account and deploy browser infrastructure first.');
  const state = (await store.get(`deployment:${accountId}`))?.config as unknown as Deployment | undefined;
  if (!state || state.accountId !== accountId || !/^shrimp-[a-f0-9]{24}$/.test(state.id) || !state.url) throw new Error('Run shrimp init to deploy browser infrastructure first.');
  const base = new URL(state.url);
  if (base.protocol !== 'https:' || !base.hostname.startsWith(`${state.id}.`) || !base.hostname.endsWith('.workers.dev') || base.username || base.password || base.port || base.pathname !== '/' || base.search || base.hash) throw new Error('Invalid saved deployment URL. Run shrimp init.');
  const token = await getBrowserAdminToken(store, state);
  const request = options.fetch ?? fetch;
  const headers = { Authorization: `Bearer ${token}` };
  const signal = AbortSignal.timeout(180_000);
  let response: Response;
  try { response = await request(new URL('/__shrimp/browser/smoke', base), { method: 'POST', headers, redirect: 'error', signal }); }
  catch { throw new Error('Browser smoke request could not complete. Cleanup is recovered by the deployment; do not assume the browser passed.'); }
  if (!response.ok) {
    // Extract only fixed diagnostic fields. Never print raw error bodies, URLs,
    // exception messages, headers, or anything else that could contain secrets.
    let detail = '';
    try {
      const failure: unknown = JSON.parse(new TextDecoder().decode(await boundedBody(response, MAX_REPORT_BYTES)));
      if (failure && typeof failure === 'object') {
        const value = failure as Record<string, unknown>;
        if (typeof value.runId === 'string' && RUN_ID.test(value.runId)) detail += ` Run: ${value.runId}.`;
        if (typeof value.stage === 'string' && BROWSER_STAGES.some(stage => stage === value.stage)) detail += ` Stage: ${value.stage}.`;
        if (typeof value.code === 'string' && BROWSER_FAILURE_CODES.some(code => code === value.code)) detail += ` Code: ${value.code}.`;
      }
    } catch { /* The HTTP status remains useful even if no safe report exists. */ }
    throw new Error(response.status === 409 ? 'A browser smoke run or its cleanup is still active. Wait before retrying.'
      : response.status === 401 || response.status === 403 ? 'Browser administration was rejected. Check your Shrimp profile and initialization.'
        : `Browser smoke failed (HTTP ${response.status}).${detail} Check the deployment and its cleanup status before retrying.`);
  }
  let result: BrowserSmokeResult;
  try { result = JSON.parse(new TextDecoder().decode(await boundedBody(response, MAX_REPORT_BYTES))) as BrowserSmokeResult; }
  catch { throw new Error('Browser service returned an invalid or oversized report.'); }
  if (!result || !RUN_ID.test(result.runId) || result.status !== 'passed' || !Array.isArray(result.checks) || result.checks.length > 32 || !result.checks.every(check => typeof check === 'string' && check.length <= 500)) throw new Error('Browser service did not return a valid passing report.');
  // Construct artifact paths locally: never send credentials to a URL supplied by a response.
  const screenshotPath = `/__shrimp/browser/artifacts/${result.runId}/screenshot.png`;
  const reportPath = `/__shrimp/browser/artifacts/${result.runId}/report.json`;
  if (options.output) {
    const screenshot = await request(new URL(screenshotPath, base), { headers, redirect: 'error', signal });
    if (!screenshot.ok) { await screenshot.body?.cancel(); throw new Error(`Could not download screenshot (HTTP ${screenshot.status}).`); }
    if (screenshot.headers.get('content-type')?.split(';')[0] !== 'image/png') { await screenshot.body?.cancel(); throw new Error('Browser artifact is not a PNG screenshot.'); }
    const bytes = await boundedBody(screenshot, MAX_SCREENSHOT_BYTES);
    if (bytes.length < 8 || ![137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) throw new Error('Browser artifact is not a valid PNG screenshot.');
    const file = await open(options.output, 'wx', 0o600);
    try { await file.writeFile(bytes); } finally { await file.close(); }
  }
  return { runId: result.runId, status: 'passed', checks: result.checks, screenshotPath, reportPath };
}
