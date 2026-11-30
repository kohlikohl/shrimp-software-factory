import { ConfigError, LABELS, parseConfig, type FactoryConfig } from './config.js';
import { GitHub, GitHubError, type Issue } from './github.js';
import { destroyRunSandbox } from './execution.js';
import { admit, createRun, delivery, enqueue, finishDelivery, repository, run, terminal, workflowId } from './store.js';
import type { Delivery, Env, Run } from './types.js';

export function log(event: string, fields: Record<string, string | number>): void {
  console.log(JSON.stringify({ service: 'shrimp-factory', event, ...fields }));
}
export function eligible(issue: Issue, config: FactoryConfig): boolean {
  return issue.state === 'open' && !issue.pull_request && config.triggers.issues.enabled
    && issue.labels.some(label => label.name.toLowerCase() === config.triggers.issues.label.toLowerCase());
}
export async function blockDelivery(env: Env, item: Delivery, reason: string): Promise<void> {
  // Invalid/missing config cannot establish eligibility. Do not consume the issue's
  // one-run slot before it is eligible (e.g. an opened issue before config is pushed).
  await finishDelivery(env, item.delivery_id, reason);
  log('delivery_blocked', { deliveryId: item.delivery_id, repositoryId: item.repository_id, issue: item.issue_number, reason });
}
export async function dispatch(env: Env, deliveryId: string): Promise<void> {
  const item = await delivery(env, deliveryId);
  if (!item) return; // Ignore forged/orphan queue messages; payload data never authorizes work.
  const id = await workflowId(deliveryId);
  const existing = await env.DB.prepare('SELECT * FROM runs WHERE repository_id = ? AND issue_number = ?')
    .bind(item.repository_id, item.issue_number).first<Run>();
  if (existing) {
    await finishDelivery(env, deliveryId);
    await startRun(env, existing.run_id);
    return;
  }
  if (item.status === 'done') return;
  const repo = await repository(env, item.repository_id);
  if (!repo) { await finishDelivery(env, deliveryId, 'repository_disabled'); return; }
  const github = new GitHub(env, repo);
  let config: FactoryConfig;
  let issue: Issue;
  try {
    issue = await github.issue(item.issue_number);
    if (issue.state !== 'open' || issue.pull_request) { await finishDelivery(env, deliveryId, 'issue_not_eligible'); return; }
    config = parseConfig(await github.config());
  } catch (error) {
    if (error instanceof ConfigError || error instanceof GitHubError && error.status === 404) {
      await blockDelivery(env, item, error instanceof ConfigError ? 'invalid_config' : 'issue_or_config_missing');
      return;
    }
    throw error;
  }
  if (!eligible(issue, config)) { await finishDelivery(env, deliveryId, 'issue_not_eligible'); return; }
  await createRun(env, item, config);
  await startRun(env, id);
}
export async function startRun(env: Env, id: string): Promise<void> {
  let item = await run(env, id);
  if (!item || !['pending', 'starting'].includes(item.status)) return;
  const repo = await repository(env, item.repository_id);
  if (!repo) { await terminal(env, id, 'cancelled', 'repository_disabled'); return; }
  if (item.status === 'pending') {
    // Pending runs may wait hours: do not start based on an old webhook or old config.
    const github = new GitHub(env, repo);
    try {
      const config = parseConfig(await github.config());
      const issue = await github.issue(item.issue_number);
      if (!eligible(issue, config)) { await terminal(env, id, 'cancelled', 'issue_not_eligible'); return; }
      await env.DB.batch([
        env.DB.prepare('UPDATE repositories SET max_concurrency = ? WHERE repository_id = ?').bind(config.execution.maxConcurrentRuns, repo.repository_id),
        env.DB.prepare("UPDATE runs SET config_json = ? WHERE run_id = ? AND status = 'pending'").bind(JSON.stringify(config), id),
      ]);
    } catch (error) {
      if (error instanceof ConfigError || error instanceof GitHubError && error.status === 404) {
        await terminal(env, id, 'blocked', 'issue_or_config_invalid'); return;
      }
      throw error;
    }
    if (!await admit(env, id)) return;
    item = (await run(env, id))!;
  }
  await env.DB.prepare("UPDATE runs SET attempt_count = attempt_count + 1, updated_at = ? WHERE run_id = ? AND status = 'starting'").bind(Date.now(), id).run();
  try {
    await env.FACTORY_WORKFLOW.create({ id: item.workflow_instance_id, params: { runId: id } });
  } catch {
    // create may have succeeded before a timeout. A deterministic ID plus status()
    // distinguishes a real instance from a handle for an instance that does not exist.
    const instance = await env.FACTORY_WORKFLOW.get(item.workflow_instance_id);
    await instance.status(); // Throw => Queue retry / scheduled recovery keeps the slot reserved.
  }
  await env.DB.prepare("UPDATE runs SET status = 'running', updated_at = ? WHERE run_id = ? AND status = 'starting'").bind(Date.now(), id).run();
  log('workflow_started', { runId: id, deliveryId: item.delivery_id, repositoryId: item.repository_id, issue: item.issue_number });
}

export async function cleanupRun(env: Env, item: Run): Promise<void> {
  const errors: unknown[] = [];
  async function attempt(action: () => Promise<void>): Promise<void> {
    try { await action(); } catch (error) { errors.push(error); }
  }
  // Each cleanup action is independent: a teardown or label failure must not
  // prevent the others. Already-absent sandboxes are successfully cleaned up.
  await attempt(() => destroyRunSandbox(env, item.run_id));
  await attempt(async () => {
    const repo = await repository(env, item.repository_id);
    if (!repo) return;
    const github = new GitHub(env, repo);
    await attempt(() => github.removeLabel(item.issue_number, LABELS.running));
    if (item.status === 'failed') await attempt(() => github.addLabel(item.issue_number, LABELS.failed));
  });
  if (errors.length) throw new AggregateError(errors, 'Run cleanup failed');
  await env.DB.prepare('UPDATE runs SET cleanup_pending = 0 WHERE run_id = ?').bind(item.run_id).run();
}

export async function recover(env: Env): Promise<void> {
  // Each item is isolated: one inaccessible repo must not prevent other repos recovering.
  async function safely(event: string, id: string, action: () => Promise<void>): Promise<void> {
    try { await action(); } catch { log(event, { id, reason: 'retryable_failure' }); }
  }
  async function reconcile(event: string, id: string, action: () => Promise<void>): Promise<void> {
    await safely(event, id, async () => {
      try { await action(); }
      finally {
        // Rotate every attempt, including failures and no-ops. Admission still uses
        // immutable created_at FIFO; reconciliation must not let one repo monopolize a batch.
        await env.DB.prepare('UPDATE runs SET updated_at = MAX(?, updated_at + 1) WHERE run_id = ?')
          .bind(Date.now(), id).run();
      }
    });
  }
  const deliveries = await env.DB.prepare("SELECT * FROM deliveries WHERE status != 'done' AND (queued_at IS NULL OR queued_at < ?) ORDER BY created_at LIMIT 100")
    .bind(Date.now() - 5 * 60_000).all<Delivery>();
  for (const item of deliveries.results) await safely('delivery_recovery_failed', item.delivery_id, () => enqueue(env, item));
  const active = await env.DB.prepare("SELECT * FROM runs WHERE status IN ('starting','running') ORDER BY updated_at, created_at, run_id LIMIT 100").all<Run>();
  for (const item of active.results) await reconcile('workflow_recovery_failed', item.run_id, async () => {
    if (item.status === 'starting') { await startRun(env, item.run_id); return; }
    const instance = await env.FACTORY_WORKFLOW.get(item.workflow_instance_id);
    const status = await instance.status();
    if (status.status === 'complete') {
      if (item.pr_url && item.branch && item.base && item.outcome === 'pr_created') await terminal(env, item.run_id, 'completed');
      else await terminal(env, item.run_id, 'failed', 'workflow_completed_without_pr');
    }
    else if (status.status === 'errored' || status.status === 'terminated') await terminal(env, item.run_id, 'failed', 'workflow_terminated');
    else if (status.status === 'unknown') throw new Error('Unknown Workflow instance');
  });
  const pending = await env.DB.prepare(`SELECT r.* FROM runs r JOIN repositories p ON p.repository_id = r.repository_id
    WHERE r.status = 'pending' AND (p.enabled = 0 OR
      (SELECT COUNT(*) FROM runs a WHERE a.repository_id = r.repository_id AND a.status IN ('starting','running')) < p.max_concurrency)
    ORDER BY r.updated_at, r.created_at, r.run_id LIMIT 100`).all<Run>();
  for (const item of pending.results) await reconcile('pending_recovery_failed', item.run_id, () => startRun(env, item.run_id));
  const dirty = await env.DB.prepare('SELECT * FROM runs WHERE cleanup_pending = 1 ORDER BY updated_at, created_at, run_id LIMIT 100').all<Run>();
  for (const item of dirty.results) await reconcile('cleanup_recovery_failed', item.run_id, () => cleanupRun(env, item));
}
