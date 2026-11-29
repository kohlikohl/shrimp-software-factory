import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { ConfigError, LABELS, parseConfig } from './config.js';
import { cleanupRun, eligible, log } from './dispatcher.js';
import { GitHub, GitHubError } from './github.js';
import { repository, run, terminal } from './store.js';
import type { Env, WorkflowParams } from './types.js';

export class FactoryWorkflow extends WorkflowEntrypoint<Env, WorkflowParams> {
  async run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep): Promise<void> {
    const id = event.payload.runId;
    const initial = await run(this.env, id);
    if (!initial || !['starting', 'running'].includes(initial.status)) return;
    // The persisted config is validated by the dispatcher, and bounds the reload's retries.
    const saved = parseConfig(initial.config_json);
    const retry = { retries: { limit: saved.execution.maxRetries, delay: '5 seconds' as const, backoff: 'exponential' as const }, timeout: '2 minutes' as const };
    let failed = false;
    try {
      const prepared = await step.do('reload-current-issue-and-config', retry, async () => {
        const repo = await repository(this.env, initial.repository_id);
        if (!repo) return { state: 'cancelled' as const };
        const github = new GitHub(this.env, repo);
        try {
          const config = parseConfig(await github.config());
          const issue = await github.issue(initial.issue_number);
          if (!eligible(issue, config)) return { state: 'cancelled' as const };
          return { state: 'ready' as const, maxRetries: config.execution.maxRetries };
        } catch (error) {
          if (error instanceof ConfigError || error instanceof GitHubError && error.status === 404) return { state: 'blocked' as const };
          throw error;
        }
      });
      if (prepared.state !== 'ready') {
        await step.do('persist-not-eligible', retry, () => terminal(this.env, id, prepared.state, 'issue_or_config_not_eligible'));
        return;
      }
      const currentRetry = { ...retry, retries: { ...retry.retries, limit: prepared.maxRetries } };
      await step.do('mark-started', currentRetry, async () => {
        await this.env.DB.prepare("UPDATE runs SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ? WHERE run_id = ? AND status IN ('starting','running')")
          .bind(Date.now(), Date.now(), id).run();
      });
      await step.do('label-in-progress', currentRetry, async () => {
        const repo = await repository(this.env, initial.repository_id);
        if (!repo) throw new Error('Repository disabled');
        await new GitHub(this.env, repo).addLabel(initial.issue_number, LABELS.running);
      });
      await step.do('pickup-comment', currentRetry, async () => {
        const repo = await repository(this.env, initial.repository_id);
        if (!repo) throw new Error('Repository disabled');
        const marker = `<!-- shrimp-factory:run:${id} -->`;
        await new GitHub(this.env, repo).ensureComment(initial.issue_number, marker,
          `🦐 Shrimp has picked up this issue.\n\nFactory run: \`${id}\`\n\nStatus: Workflow initialized successfully.`);
      });
      // Phase 2 intentionally performs no AI work, code changes, PR creation or merge.
      await step.do('remove-in-progress', currentRetry, async () => {
        const repo = await repository(this.env, initial.repository_id);
        if (!repo) throw new Error('Repository disabled');
        await new GitHub(this.env, repo).removeLabel(initial.issue_number, LABELS.running);
      });
      await step.do('persist-completed', currentRetry, () => terminal(this.env, id, 'completed', undefined, false));
    } catch {
      failed = true;
      // Persist only a safe classification, never error.message or GitHub response bodies.
      await step.do('persist-failed', retry, () => terminal(this.env, id, 'failed', 'workflow_step_failed'));
      log('workflow_failed', { runId: id, deliveryId: initial.delivery_id, repositoryId: initial.repository_id, issue: initial.issue_number, reason: 'workflow_step_failed' });
    }
    // If cleanup exhausts its retries, D1 retains cleanup_pending for scheduled recovery.
    await step.do('terminal-cleanup', retry, async () => {
      const item = await run(this.env, id);
      if (item?.cleanup_pending) await cleanupRun(this.env, item);
    });
    // Reflect terminal business failure in Cloudflare's own instance status too.
    if (failed) throw new Error('workflow_step_failed');
  }
}
