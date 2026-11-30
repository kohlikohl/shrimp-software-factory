import { parseConfig } from './config.js';
import { GitHub } from './github.js';
import { ProgressReporter } from './progress.js';
import type { Env, Repository } from './types.js';

/** Cron reconciles terminal updates and supplies heartbeats during durable retry
 * backoff or paused workflows. D1 leases serialize it with the live writer. */
export async function recoverProgress(env: Env): Promise<void> {
  try {
    const rows = await env.DB.prepare(`SELECT r.run_id, r.issue_number, r.status, r.config_json, r.started_at, r.created_at,
      p.state_json, repo.repository_id, repo.installation_id, repo.owner, repo.name, repo.enabled, repo.max_concurrency
      FROM run_progress p JOIN runs r ON r.run_id = p.run_id
      JOIN repositories repo ON repo.repository_id = r.repository_id
      WHERE (r.status IN ('completed', 'failed') AND (
        json_extract(p.state_json, '$.activity') != r.status OR
        json_extract(p.state_json, '$.delivered') !=
          CAST(json_extract(p.state_json, '$.target') AS TEXT) || ':' || CAST(json_extract(p.state_json, '$.sequence') AS TEXT)
      )) OR (r.status IN ('starting', 'running') AND
        MAX(COALESCE(json_extract(p.state_json, '$.lastAttemptAt'), 0), json_extract(p.state_json, '$.lastPostedAt'))
          <= ? - COALESCE(json_extract(r.config_json, '$.progress.intervalSeconds'), 180) * 1000)
      ORDER BY r.updated_at LIMIT 100`).bind(Date.now()).all<Repository & {
        run_id: string; issue_number: number; status: 'completed' | 'failed' | 'starting' | 'running'; config_json: string;
        started_at: number | null; created_at: number;
      }>();
    for (const row of rows.results) {
      try {
        const config = parseConfig(row.config_json);
        const reporter = new ProgressReporter(env, new GitHub(env, row), row.run_id, row.issue_number,
          row.started_at ?? row.created_at, config.progress);
        if (row.status === 'completed' || row.status === 'failed') await reporter.report(row.status);
        else await reporter.heartbeat();
      } catch { /* Malformed/stale config or API outage must not affect recovery. */ }
    }
  } catch {
    // Also tolerates a rollout before the additive migration is applied.
    console.log(JSON.stringify({ service: 'shrimp-factory', event: 'progress_recovery_failed' }));
  }
}
