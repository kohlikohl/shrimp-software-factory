import { LABELS } from './config.js';
import { dispatch, log, recover } from './dispatcher.js';
import { delivery, enqueue, repository } from './store.js';
import { recoverProgress } from './progress-recovery.js';
import { browserRequest, recoverBrowsers } from './browser.js';
import type { Env, QueueEvent } from './types.js';
export { FactoryWorkflow } from './workflow.js';
export { Sandbox } from '@cloudflare/sandbox';
export { OpenAICredentials } from './credentials.js';

const LIMIT = 1024 * 1024;
const ACTIONS = new Set(['opened', 'reopened', 'edited', 'labeled', 'unlabeled', 'closed']);
function json(body: unknown, status = 200): Response { return Response.json(body, { status }); }
export async function verifySignature(secret: string, body: Uint8Array, signature: string | null): Promise<boolean> {
  if (!secret || !signature || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const bytes = Uint8Array.from(signature.slice(7).match(/../g)!, byte => parseInt(byte, 16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, bytes, new Uint8Array(body));
}
async function limitedBody(request: Request): Promise<Uint8Array | null> {
  if (Number(request.headers.get('content-length')) > LIMIT) return null;
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    length += result.value.byteLength;
    if (length > LIMIT) { await reader.cancel(); return null; }
    chunks.push(result.value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  return body;
}
function positiveId(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0; }

export async function webhook(request: Request, env: Env): Promise<Response> {
  const raw = await limitedBody(request);
  if (!raw) return json({ error: 'payload_too_large' }, 413);
  if (!await verifySignature(env.GITHUB_WEBHOOK_SECRET, raw, request.headers.get('x-hub-signature-256'))) return json({ error: 'invalid_signature' }, 401);
  const eventType = request.headers.get('x-github-event');
  if (eventType === 'ping') return json({ accepted: false, reason: 'ping' });
  if (eventType !== 'issues') return json({ accepted: false, reason: 'unsupported_event' });
  let body: { action?: string; installation?: { id?: number }; repository?: { id?: number }; issue?: { number?: number; pull_request?: unknown }; label?: { name?: string } };
  try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); }
  catch { return json({ error: 'invalid_json' }, 400); }
  if (!body || typeof body !== 'object') return json({ error: 'invalid_payload' }, 400);
  if (!body.action || !ACTIONS.has(body.action) || body.issue?.pull_request) return json({ accepted: false, reason: 'unsupported_action' });
  if ((body.action === 'labeled' || body.action === 'unlabeled') && typeof body.label?.name === 'string'
    && Object.values(LABELS).some(label => label === body.label!.name!.toLowerCase())) return json({ accepted: false, reason: 'lifecycle_label' });
  const deliveryId = request.headers.get('x-github-delivery');
  if (!deliveryId || !/^[a-zA-Z0-9-]{1,100}$/.test(deliveryId) || !positiveId(body.repository?.id) || !positiveId(body.installation?.id) || !positiveId(body.issue?.number)) return json({ error: 'invalid_payload' }, 400);
  const repo = await repository(env, body.repository.id);
  if (!repo || repo.installation_id !== body.installation.id) return json({ error: 'unregistered_repository' }, 403);
  await env.DB.prepare(`INSERT OR IGNORE INTO deliveries(delivery_id, repository_id, issue_number, event_type, created_at)
    VALUES (?, ?, ?, ?, ?)`)
    .bind(deliveryId, repo.repository_id, body.issue.number, `${eventType}.${body.action}`, Date.now()).run();
  const item = (await delivery(env, deliveryId))!;
  if (item.repository_id !== repo.repository_id || item.issue_number !== body.issue.number) return json({ error: 'delivery_conflict' }, 409);
  if (item.status === 'done') return json({ accepted: true, duplicate: true });
  await enqueue(env, item);
  log('webhook_queued', { deliveryId, repositoryId: repo.repository_id, issue: body.issue.number });
  return json({ accepted: true }, 202);
}

const worker: ExportedHandler<Env, QueueEvent> = {
  async fetch(request, env) {
    const browser = await browserRequest(request, env);
    if (browser) return browser;
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && path === '/health') {
      try {
        const schema = await env.DB.prepare('SELECT version FROM runtime_schema WHERE version = 2').first<{ version: number }>();
        if (!schema) return json({ service: 'shrimp-factory', error: 'schema_not_ready' }, 503);
        return json({ ok: true, service: 'shrimp-factory', schemaVersion: 2, deploymentId: env.DEPLOYMENT_ID ?? 'unknown' });
      } catch { return json({ service: 'shrimp-factory', error: 'database_unavailable' }, 503); }
    }
    if (request.method !== 'POST' || !['/webhook', '/webhooks/github'].includes(path)) return json({ error: 'not_found' }, 404);
    try { return await webhook(request, env); }
    catch { log('webhook_failed', { reason: 'retryable_failure' }); return json({ error: 'temporarily_unavailable' }, 503); }
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        if (!message.body || typeof message.body.deliveryId !== 'string' || !/^[a-zA-Z0-9-]{1,100}$/.test(message.body.deliveryId)) { message.ack(); continue; }
        await dispatch(env, message.body.deliveryId);
        message.ack();
      } catch {
        log('queue_retry', { deliveryId: message.body?.deliveryId ?? 'invalid', reason: 'retryable_failure' });
        message.retry({ delaySeconds: 30 });
      }
    }
  },
  async scheduled(_controller, env, ctx) { ctx.waitUntil(Promise.all([recover(env), recoverProgress(env), recoverBrowsers(env)])); },
};
export default worker;
