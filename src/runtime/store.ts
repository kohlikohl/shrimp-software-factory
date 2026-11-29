import type { Delivery, Env, Repository, Run } from './types.js';
import type { FactoryConfig } from './config.js';

export function repository(env: Env, id: number): Promise<Repository | null> {
  return env.DB.prepare('SELECT * FROM repositories WHERE repository_id = ? AND enabled = 1').bind(id).first<Repository>();
}
export function delivery(env: Env, id: string): Promise<Delivery | null> {
  return env.DB.prepare('SELECT * FROM deliveries WHERE delivery_id = ?').bind(id).first<Delivery>();
}
export function run(env: Env, id: string): Promise<Run | null> {
  return env.DB.prepare('SELECT * FROM runs WHERE run_id = ?').bind(id).first<Run>();
}
export async function workflowId(deliveryId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(deliveryId));
  return `factory-${Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('')}`;
}
export async function enqueue(env: Env, item: Delivery): Promise<void> {
  if (item.status === 'done') return;
  // A successful response always follows Queue's durable send, never precedes it.
  // Crash after send is safe: another send is harmless; a crash before send is recovered from D1.
  await env.EVENTS.send({ deliveryId: item.delivery_id });
  await env.DB.prepare("UPDATE deliveries SET status = 'queued', queued_at = ? WHERE delivery_id = ? AND status != 'done'")
    .bind(Date.now(), item.delivery_id).run();
}
export async function finishDelivery(env: Env, id: string, reason?: string): Promise<void> {
  await env.DB.prepare("UPDATE deliveries SET status = 'done', error = ? WHERE delivery_id = ?")
    .bind(reason ?? null, id).run();
}
export async function createRun(env: Env, item: Delivery, config: FactoryConfig): Promise<string> {
  const id = await workflowId(item.delivery_id);
  const now = Date.now();
  // D1 batch is transactional. A delivery cannot be marked consumed without its run.
  await env.DB.batch([
    env.DB.prepare('UPDATE repositories SET max_concurrency = ? WHERE repository_id = ? AND enabled = 1').bind(config.execution.maxConcurrentRuns, item.repository_id),
    env.DB.prepare(`INSERT OR IGNORE INTO runs(run_id, workflow_instance_id, delivery_id, repository_id, issue_number, status, config_json, created_at, updated_at)
      SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ? WHERE EXISTS (SELECT 1 FROM repositories WHERE repository_id = ? AND enabled = 1)`)
      .bind(id, id, item.delivery_id, item.repository_id, item.issue_number, JSON.stringify(config), now, now, item.repository_id),
    env.DB.prepare("UPDATE deliveries SET status = 'done' WHERE delivery_id = ?").bind(item.delivery_id),
  ]);
  return id;
}
export async function admit(env: Env, id: string): Promise<boolean> {
  // One serialized SQLite statement owns the capacity check and slot acquisition.
  // No read/count-then-write race, even with many Queue consumers and cron invocations.
  const result = await env.DB.prepare(`UPDATE runs SET status = 'starting', updated_at = ?, started_at = ?
    WHERE run_id = ? AND status = 'pending'
    AND EXISTS (SELECT 1 FROM repositories p WHERE p.repository_id = runs.repository_id AND p.enabled = 1
      AND (SELECT COUNT(*) FROM runs active WHERE active.repository_id = p.repository_id AND active.status IN ('starting','running')) < p.max_concurrency)
    AND NOT EXISTS (SELECT 1 FROM runs same_issue WHERE same_issue.repository_id = runs.repository_id
      AND same_issue.issue_number = runs.issue_number AND same_issue.status IN ('starting','running'))
    AND NOT EXISTS (SELECT 1 FROM runs older WHERE older.repository_id = runs.repository_id AND older.status = 'pending'
      AND (older.created_at < runs.created_at OR (older.created_at = runs.created_at AND older.run_id < runs.run_id)))`)
    .bind(Date.now(), Date.now(), id).run();
  return result.meta.changes === 1;
}
export async function terminal(env: Env, id: string, state: 'completed' | 'failed' | 'skipped' | 'blocked' | 'cancelled', error?: string, needsCleanup = true): Promise<void> {
  await env.DB.prepare(`UPDATE runs SET status = ?, updated_at = ?, completed_at = ?, error = ?, cleanup_pending = ?
    WHERE run_id = ? AND status IN ('starting','running','pending')`)
    .bind(state, Date.now(), Date.now(), error ?? null, !needsCleanup || ['skipped', 'blocked', 'cancelled'].includes(state) ? 0 : 1, id).run();
}
