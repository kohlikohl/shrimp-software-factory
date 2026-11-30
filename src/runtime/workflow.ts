import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { ConfigError, LABELS, parseConfig } from './config.js';
import { cleanupRun, eligible, log } from './dispatcher.js';
import { executeIssue, publishIssueBranch } from './execution.js';
import { GitHub, GitHubError } from './github.js';
import { ProgressReporter } from './progress.js';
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
    let progress: ProgressReporter | undefined;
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
      progress = new ProgressReporter(this.env, github, id, initial.issue_number, initial.started_at ?? Date.now(), prepared.config.progress);
      const reporter = progress;
      const branch = `shrimp/issue-${initial.issue_number}-${id}`;
      const title = `Fix #${initial.issue_number}: ${(prepared.issue.title ?? 'Issue implementation').replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 160)}`;
      await step.do('mark-started', currentRetry, async () => {
        await this.env.DB.prepare("UPDATE runs SET status = 'running', started_at = COALESCE(started_at, ?), config_json = ?, updated_at = ? WHERE run_id = ? AND status IN ('starting','running')")
          .bind(Date.now(), JSON.stringify(prepared.config), Date.now(), id).run();
      });
      await step.do('label-in-progress', currentRetry, () => github.addLabel(initial.issue_number, LABELS.running));
      await step.do('pickup-comment', currentRetry, () => github.ensureComment(initial.issue_number,
        `<!-- shrimp-factory:run:${id} -->`, `Shrimp has picked up this issue.\n\nFactory run: \`${id}\``));
      // If GitHub cannot create the draft yet, the issue remains the reporting
      // destination. Reporting/publication preparation must not block coding.
      const draft = await step.do('early-draft-pull-request', currentRetry, () => reporter.during('early-draft', 'plan', async () => {
        try {
          const created = await github.ensureDraftPullRequest(branch, prepared.snapshot, title,
            `Closes #${initial.issue_number}\n\nImplementation in progress. Factory-managed progress updates appear below.\n\nFactory run: \`${id}\``);
          if (!/^https:\/\/github\.com\//.test(created.pr.html_url) || created.pr.head.ref !== branch
            || created.pr.base.ref !== prepared.snapshot.branch || !Number.isSafeInteger(created.pr.number) || created.pr.number < 1) throw new Error('Invalid draft pull request');
          await this.env.DB.prepare('UPDATE runs SET pr_url = ?, branch = ?, base = ?, updated_at = ? WHERE run_id = ?')
            .bind(created.pr.html_url, branch, prepared.snapshot.branch, Date.now(), id).run();
          await reporter.target(created.pr.number);
          return created;
        } catch { await reporter.report('draft_unavailable'); return null; }
      }));
      // Reattach on replay even when the early-draft step was cached.
      if (draft) await reporter.target(draft.pr.number);
      phase = 'execution_failed';
      const result = await step.do('execute-issue', { retries: { limit: 0, delay: '5 seconds' }, timeout: '45 minutes' },
        () => reporter.during('execution', 'sandbox', () => executeIssue(this.env, id, prepared.repo, prepared.issue, prepared.config,
          { snapshot: prepared.snapshot, progress: reporter })));
      if (result.branch !== branch || !result.base) throw new Error('Invalid execution result');
      await step.do('persist-execution-result', currentRetry, async () => {
        await this.env.DB.prepare("UPDATE runs SET branch = ?, base = ?, outcome = 'executed', updated_at = ? WHERE run_id = ?")
          .bind(branch, result.base, Date.now(), id).run();
      });
      phase = 'push_failed';
      await step.do('push-feature-branch', currentRetry, () => reporter.during('publication', 'publication',
        () => publishIssueBranch(this.env, id, prepared.repo, branch, { snapshot: prepared.snapshot, publicationParent: draft?.headSha })));
      phase = 'pull_request_failed';
      const pr = await step.do('create-pull-request', currentRetry, () => reporter.during('pull-request', 'pull_request', async () => {
        const body = `Closes #${initial.issue_number}\n\n## Summary\n\n<pre>${plainSummary(result.summary)}</pre>\n\n## Validation\n\nSee the execution summary above for checks reported by the agent. These results are untrusted and require human review.\n\nFactory run: \`${id}\``;
        const created = await github.ensurePullRequest(branch, result.base, title, body, true);
        await github.updatePullRequest(created.number, title, body);
        await reporter.target(created.number);
        return created;
      }));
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
      await step.do('ready-for-review', currentRetry, () => github.markPullRequestReady(pr.number));
      await step.do('persist-completed', currentRetry, () => terminal(this.env, id, 'completed'));
      await reporter.report('completed');
    } catch {
      failed = true;
      await progress?.report('failed');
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
