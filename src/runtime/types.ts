/// <reference types="@cloudflare/workers-types" />

export interface Env {
  SANDBOX: DurableObjectNamespace<import('@cloudflare/sandbox').Sandbox>;
  OPENAI_CREDENTIALS: DurableObjectNamespace<import('./credentials.js').OpenAICredentials>;
  OPENAI_OAUTH_SEED?: string;
  DB: D1Database;
  EVENTS: Queue<QueueEvent>;
  FACTORY_WORKFLOW: Workflow<WorkflowParams>;
  GITHUB_APP_ID: string;
  GITHUB_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
  DEPLOYMENT_ID?: string;
  BROWSER?: BrowserRun;
  ARTIFACTS?: R2Bucket;
  BROWSER_ADMIN_TOKEN?: string;
}
export interface QueueEvent { deliveryId: string }
export interface WorkflowParams { runId: string }
export interface Repository {
  repository_id: number;
  installation_id: number;
  owner: string;
  name: string;
  enabled: number;
  max_concurrency: number;
}
export interface Delivery {
  delivery_id: string;
  repository_id: number;
  issue_number: number;
  status: 'pending' | 'queued' | 'done';
}
export interface Run {
  run_id: string;
  delivery_id: string;
  repository_id: number;
  issue_number: number;
  status: 'pending' | 'starting' | 'running' | 'completed' | 'failed' | 'skipped' | 'blocked' | 'cancelled';
  workflow_instance_id: string;
  attempt_count: number;
  cleanup_pending: number;
  config_json: string;
  pr_url: string | null;
  branch: string | null;
  base: string | null;
  outcome: string | null;
  created_at: number;
  started_at: number | null;
  updated_at: number;
}
