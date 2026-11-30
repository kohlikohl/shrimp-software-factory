import type { FactoryConfig } from './config.js';
import { GitHub } from './github.js';
import type { Env } from './types.js';

// Only factory-owned vocabulary crosses the public reporting boundary. Never use
// model text, tool arguments/results, provider errors, or exception messages.
export const ACTIVITIES = {
  plan: 'Inspect repository guidance, implement the issue, review changes, and run proportionate validation.',
  draft_unavailable: 'Draft pull request unavailable; continuing progress reporting on the originating issue',
  sandbox: 'Initializing sandbox and trusted Pi configuration',
  initialized: 'Sandbox initialized; inspecting repository',
  dependencies: 'Installing dependencies',
  dependencies_done: 'Dependency installation finished',
  implementation: 'Implementing changes',
  milestone: 'Code changes recorded',
  delegation: 'Delegating a bounded task',
  delegated: 'Delegated task returned',
  review: 'Reviewing changes',
  reviewed: 'Review task returned',
  validation: 'Running tests and validation',
  validated: 'Validation tool completed successfully',
  tool_failed: 'A tool reported failure; investigating or retrying',
  retry: 'Retrying an execution or workflow operation',
  recovered: 'Retry completed; resuming implementation',
  settled: 'Agent work settled; checking implementation report',
  publication: 'Publishing implementation branch',
  pull_request: 'Preparing pull request for human review',
  completed: 'Completed; ready for human review',
  failed: 'Workflow failed; human attention required',
} as const;
export type Activity = keyof typeof ACTIVITIES;
interface State {
  startedAt: number;
  finishedAt?: number;
  target: number;
  sequence: number;
  activity: Activity;
  completed: Activity[];
  delivered: string;
  lastPostedAt: number;
  lastAttemptAt?: number;
  attempts: Record<string, number>;
}
const CHECKLIST: Activity[] = ['initialized', 'milestone', 'reviewed', 'validated', 'completed'];
export function progressBody(state: State, intervalSeconds: number, heartbeat: boolean): string {
  const seconds = Math.max(0, Math.floor(((state.finishedAt ?? Date.now()) - state.startedAt) / 1000));
  const terminal = state.activity === 'completed' || state.activity === 'failed';
  return `## Shrimp Software Factory — ${state.activity === 'completed' ? 'Completed' : state.activity === 'failed' ? 'Blocked' : 'In progress'}\n\n`
    + `Elapsed: ${Math.floor(seconds / 60)}m ${seconds % 60}s\n\nCurrent activity: ${ACTIVITIES[state.activity]}.\n\n`
    + CHECKLIST.map(key => `- [${state.completed.includes(key) ? 'x' : ' '}] ${ACTIVITIES[key]}`).join('\n')
    + `\n\nLatest progress: ${ACTIVITIES[state.activity]}.${heartbeat ? ' Heartbeat: still working; no new milestone.' : ''}`
    + `\n\nBlockers: ${state.activity === 'failed' ? 'Workflow failed. Inspect factory run diagnostics.' : state.activity === 'tool_failed' ? 'A tool reported failure; recovery is in progress.' : 'None reported.'}`
    + (terminal ? '' : `\n\nNext periodic update in ${intervalSeconds} seconds.`);
}

/** One serialized writer per workflow step; durable markers reconcile lost responses. */
export class ProgressReporter {
  private queue: Promise<void> = Promise.resolve();
  private state?: State;
  constructor(private env: Env, private github: GitHub, private id: string, private issue: number,
    private startedAt: number, private config: FactoryConfig['progress']) {}

  private async load(): Promise<State> {
    if (!this.state) {
      const row = await this.env.DB.prepare('SELECT state_json FROM run_progress WHERE run_id = ?').bind(this.id).first<{ state_json: string }>();
      this.state = row ? JSON.parse(row.state_json) as State : {
        startedAt: this.startedAt, target: this.issue, sequence: 0, activity: 'plan', completed: [], delivered: '', lastPostedAt: 0, attempts: {},
      };
    }
    return this.state;
  }
  private save(state: State): Promise<unknown> {
    return this.env.DB.prepare('INSERT INTO run_progress(run_id, state_json) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET state_json = excluded.state_json')
      .bind(this.id, JSON.stringify(state)).run();
  }
  private safe(work: () => Promise<void>): Promise<void> {
    if (!this.config.enabled) return Promise.resolve();
    this.queue = this.queue.then(work).catch(() => {
      // No error body: reporting is best effort and cannot fail execution.
      console.log(JSON.stringify({ service: 'shrimp-factory', event: 'progress_reporting_failed', runId: this.id }));
    });
    return this.queue;
  }
  private async post(state: State, periodic = false): Promise<void> {
    const fingerprint = `${state.target}:${state.sequence}`;
    const heartbeat = state.delivered === fingerprint;
    if (heartbeat && !periodic) return;
    const marker = `<!-- shrimp-factory:progress:${this.id}:${state.sequence} -->`;
    const owner = crypto.randomUUID();
    const lease = await this.env.DB.prepare('UPDATE run_progress SET lock_owner = ?, lock_until = ? WHERE run_id = ? AND lock_until <= ?')
      .bind(owner, Date.now() + 30_000, this.id, Date.now()).run();
    if (!lease.meta.changes) return;
    try {
      state.lastAttemptAt = Date.now();
      // Heartbeat/recovery writers must never overwrite a newer workflow event.
      const attempt = await this.env.DB.prepare(`UPDATE run_progress SET state_json = json_set(state_json, '$.lastAttemptAt', ?)
        WHERE run_id = ? AND json_extract(state_json, '$.sequence') = ? AND json_extract(state_json, '$.target') = ?`)
        .bind(state.lastAttemptAt, this.id, state.sequence, state.target).run();
      if (!attempt.meta.changes) return;
      await this.github.upsertProgressComment(state.target, marker, progressBody(state, this.config.intervalSeconds, heartbeat));
      state.delivered = fingerprint;
      state.lastPostedAt = Date.now();
      await this.env.DB.prepare(`UPDATE run_progress SET state_json = json_set(state_json, '$.delivered', ?, '$.lastPostedAt', ?)
        WHERE run_id = ? AND json_extract(state_json, '$.sequence') = ? AND json_extract(state_json, '$.target') = ?`)
        .bind(state.delivered, state.lastPostedAt, this.id, state.sequence, state.target).run();
    } finally {
      await this.env.DB.prepare('UPDATE run_progress SET lock_owner = NULL, lock_until = 0 WHERE run_id = ? AND lock_owner = ?')
        .bind(this.id, owner).run();
    }
  }
  report(activity: Activity): Promise<void> {
    return this.safe(async () => {
      const state = await this.load();
      // Repeated Pi tools/turns are not new milestones. Keep comments bounded.
      const changed = state.activity !== activity;
      state.activity = activity;
      if (activity === 'completed' || activity === 'failed') state.finishedAt ??= Date.now();
      if (!state.completed.includes(activity) || changed && (activity === 'tool_failed' || activity === 'retry')) {
        if (!state.completed.includes(activity)) state.completed.push(activity);
        state.sequence++;
        await this.save(state); // Persist intent BEFORE attempting GitHub.
      } else if (changed) await this.save(state);
      await this.post(state);
    });
  }
  target(number: number): Promise<void> {
    return this.safe(async () => {
      const state = await this.load();
      state.target = number;
      await this.save(state);
      await this.post(state);
    });
  }
  heartbeat(): Promise<void> {
    return this.safe(async () => {
      const state = await this.load();
      if (Date.now() - Math.max(state.lastPostedAt, state.lastAttemptAt ?? 0) >= this.config.intervalSeconds * 1000) await this.post(state, true);
    });
  }
  /** Timer runs independently of streamed output, including silent tool calls. */
  async during<T>(name: string, activity: Activity, work: () => Promise<T>): Promise<T> {
    await this.safe(async () => {
      const state = await this.load();
      state.attempts[name] = (state.attempts[name] ?? 0) + 1;
      if (state.attempts[name] > 1) {
        state.activity = 'retry'; state.sequence++;
        await this.save(state);
        await this.post(state);
      } else await this.save(state);
    });
    await this.report(activity);
    // At most one outstanding heartbeat; a slow GitHub request cannot grow a queue.
    let ticking = false;
    const timer = this.config.enabled ? setInterval(() => {
      if (!ticking) { ticking = true; void this.heartbeat().finally(() => { ticking = false; }); }
    }, Math.min(1_000, this.config.intervalSeconds * 1000)) : undefined;
    try { return await work(); }
    finally { if (timer !== undefined) clearInterval(timer); await this.queue; }
  }
  piEvent(event: Record<string, unknown>): void {
    let activity: Activity | undefined;
    const category = event.category;
    if (event.type === 'retry_start') activity = 'retry';
    else if (event.type === 'retry_end') activity = event.error === true ? 'tool_failed' : 'recovered';
    else if (event.type === 'tool_execution_end' && event.error === true) activity = 'tool_failed';
    else if (event.type === 'tool_execution_start') {
      if (category === 'dependencies') activity = 'dependencies';
      else if (category === 'validation') activity = 'validation';
      else if (category === 'review') activity = 'review';
      else if (category === 'delegation') activity = 'delegation';
      else if (event.tool === 'edit' || event.tool === 'write') activity = 'implementation';
    } else if (event.type === 'tool_execution_end') {
      if (category === 'dependencies') activity = 'dependencies_done';
      else if (category === 'validation') activity = 'validated';
      else if (category === 'review') activity = 'reviewed';
      else if (category === 'delegation') activity = 'delegated';
      else if (event.tool === 'edit' || event.tool === 'write') activity = 'milestone';
    } else if (event.type === 'agent_settled') activity = 'settled';
    if (activity) void this.report(activity);
  }
}
