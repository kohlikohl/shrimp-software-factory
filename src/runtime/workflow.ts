import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { ConfigError, LABELS, parseConfig } from './config.js';
import { cleanupRun, eligible, log } from './dispatcher.js';
import { executeIssue, publishIssueBranch } from './execution.js';
import { GitHub, GitHubError } from './github.js';
import { repository, run, terminal } from './store.js';
import type { Env, WorkflowParams } from './types.js';

// Summaries are untrusted agent output, not instructions or trusted Markdown.
function plainSummary(value: string): string {
  return value.slice(0, 12_000).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export class FactoryWorkflow extends WorkflowEntrypoint<Env, WorkflowParams> {
  async run(event: WorkflowEvent<WorkflowParams>, step: WorkflowStep): Promise<void> {
    const id = event.payload.runId;
    const initial = await run(this.env, id);
    if (!initial || !['starting', 'running'].includes(initial.status)) return;
    const saved = parseConfig(initial.config_json);
    const retry = { retries: { limit: saved.execution.maxRetries, delay: '5 seconds' as const, backoff: 'exponential' as const }, timeout: '2 minutes' as const };
    let failed = false;
    let phase = 'preparation_failed';
    try {
      const prepared = await step.do('reload-current-issue-and-config', retry, async () => {
        const repo = await repository(this.env, initial.repository_id);
        if (!repo) return { state: 'cancelled' as const };
        const github = new GitHub(this.env, repo);
        try {
          const snapshot = await github.baseSnapshot();
          const config = parseConfig(await github.readFile('factory.yaml', snapshot.sha));
          const issue = await github.issue(initial.issue_number);
          if (!eligible(issue, config)) return { state: 'cancelled' as const };
          // Workflow step output freezes the trusted config and issue for execution/replay.
          return { state: 'ready' as const, repo, config, snapshot, issue: { title: issue.title, body: issue.body ?? undefined } };
        } catch (error) {
          if (error instanceof ConfigError || error instanceof GitHubError && error.status === 404) return { state: 'blocked' as const };
          throw error;
        }
      });
      if (prepared.state !== 'ready') {
        await step.do('persist-not-eligible', retry, () => terminal(this.env, id, prepared.state, 'issue_or_config_not_eligible'));
        return;
      }
      const currentRetry = { ...retry, retries: { ...retry.retries, limit: prepared.config.execution.maxRetries } };
      const github = new GitHub(this.env, prepared.repo);
      await step.do('mark-started', currentRetry, async () => {
        await this.env.DB.prepare("UPDATE runs SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ? WHERE run_id = ? AND status IN ('starting','running')")
          .bind(Date.now(), Date.now(), id).run();
      });
      await step.do('label-in-progress', currentRetry, () => github.addLabel(initial.issue_number, LABELS.running));
      await step.do('pickup-comment', currentRetry, () => github.ensureComment(initial.issue_number,
        `<!-- shrimp-factory:run:${id} -->`, `Shrimp has picked up this issue.\n\nFactory run: \`${id}\``));
      phase = 'execution_failed';
      const result = await step.do('execute-issue', { retries: { limit: 0, delay: '5 seconds' }, timeout: '45 minutes' },
        () => executeIssue(this.env, id, prepared.repo, prepared.issue, prepared.config, { snapshot: prepared.snapshot }));
      const branch = `shrimp/issue-${initial.issue_number}-${id}`;
      if (result.branch !== branch || !result.base) throw new Error('Invalid execution result');
      await step.do('persist-execution-result', currentRetry, async () => {
        await this.env.DB.prepare("UPDATE runs SET branch = ?, base = ?, outcome = 'executed', updated_at = ? WHERE run_id = ?")
          .bind(branch, result.base, Date.now(), id).run();
      });
      phase = 'push_failed';
      await step.do('push-feature-branch', currentRetry, () => publishIssueBranch(this.env, id, prepared.repo, branch, { snapshot: prepared.snapshot }));
      phase = 'pull_request_failed';
      const pr = await step.do('create-pull-request', currentRetry, () => github.ensurePullRequest(branch, result.base,
        `Fix #${initial.issue_number}: ${(prepared.issue.title ?? 'Issue implementation').replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 160)}`,
        `Closes #${initial.issue_number}\n\n## Summary\n\n<pre>${plainSummary(result.summary)}</pre>\n\n## Validation\n\nSee the execution summary above for checks reported by the agent. These results are untrusted and require human review.\n\nFactory run: \`${id}\``));
      if (!/^https:\/\/github\.com\//.test(pr.html_url) || pr.head.ref !== branch || pr.base.ref !== result.base) throw new Error('Invalid pull request result');
      phase = 'persistence_failed';
      await step.do('persist-pull-request', currentRetry, async () => {
        await this.env.DB.prepare("UPDATE runs SET pr_url = ?, branch = ?, base = ?, outcome = 'pr_created', updated_at = ? WHERE run_id = ?")
          .bind(pr.html_url, branch, result.base, Date.now(), id).run();
      });
      phase = 'review_notification_failed';
      await step.do('label-review', currentRetry, () => github.addLabel(initial.issue_number, LABELS.review));
      await step.do('pull-request-comment', currentRetry, () => github.ensureComment(initial.issue_number,
        `<!-- shrimp-factory:pr:${id} -->`, `Ready for human review: ${pr.html_url}\n\nFactory run: \`${id}\``));
      await step.do('persist-completed', currentRetry, () => terminal(this.env, id, 'completed'));
    } catch {
      failed = true;
      // Persist classifications only, never agent output, tokens or response bodies.
      await step.do('persist-failed', retry, async () => {
        await this.env.DB.prepare('UPDATE runs SET outcome = CASE WHEN pr_url IS NOT NULL THEN outcome ELSE ? END WHERE run_id = ?').bind(phase, id).run();
        await terminal(this.env, id, 'failed', phase);
      });
      log('workflow_failed', { runId: id, deliveryId: initial.delivery_id, repositoryId: initial.repository_id, issue: initial.issue_number, reason: phase });
    }
    // D1 retains cleanup_pending if cleanup exhausts retries; cron resumes it.
    await step.do('terminal-cleanup', retry, async () => {
      const item = await run(this.env, id);
      if (item?.cleanup_pending) await cleanupRun(this.env, item);
    });
    if (failed) throw new Error('workflow_step_failed');
  }
}
