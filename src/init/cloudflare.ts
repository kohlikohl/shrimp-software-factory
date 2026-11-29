import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CredentialStore } from '../storage.js';
import type { GitHubCredentials } from '../auth/github.js';
import { wranglerArgs } from '../auth/providers.js';
import { run, type Run, type Repository } from './process.js';
import { deploymentState, saveDeployment, type Deployment } from './state.js';

export function wranglerConfig(state: Deployment, workerPath = fileURLToPath(new URL('../runtime/worker.js', import.meta.url))) {
  return {
    name: state.id, account_id: state.accountId, main: workerPath, compatibility_date: '2026-04-01', workers_dev: true,
    vars: { DEPLOYMENT_ID: state.id },
    triggers: { crons: ['* * * * *'] },
    d1_databases: [{ binding: 'DB', database_name: `${state.id}-db`, database_id: state.databaseId, migrations_dir: 'migrations' }],
    queues: { producers: [{ binding: 'EVENTS', queue: `${state.id}-events` }], consumers: [{ queue: `${state.id}-events`, max_batch_size: 1, max_retries: 3 }] },
    workflows: [{ binding: 'FACTORY_WORKFLOW', name: `${state.id}-workflow`, class_name: 'FactoryWorkflow' }],
  };
}
export const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`;
export function registrationSql(repository: Repository, installationId: number, repositoryId: number) {
  if (![installationId, repositoryId].every(id => Number.isSafeInteger(id) && id > 0)) throw new Error('Invalid GitHub registration identifiers.');
  return `INSERT INTO repositories (repository_id, installation_id, owner, name) VALUES (${repositoryId}, ${installationId}, ${sqlString(repository.owner)}, ${sqlString(repository.repo)}) ON CONFLICT(repository_id) DO UPDATE SET installation_id = excluded.installation_id, owner = excluded.owner, name = excluded.name;`;
}
export interface ProvisionOptions { execute?: Run; assets?: URL; fetch?: typeof fetch }
export async function provision(store: CredentialStore, state: Deployment, options: ProvisionOptions = {}) {
  // Re-read the binding before any deployment, including callers holding stale metadata.
  const current = await deploymentState(store, state.accountId);
  if (current.id !== state.id || current.appId !== state.appId) throw new Error('Deployment binding changed. Retry onboarding.');
  const execute = options.execute ?? run;
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-deploy-'));
  // Never read the consumer checkout's Wrangler config, .env files, or runtime source.
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: state.accountId, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
  const wrangler = (args: string[], input?: string) => execute('npx', [...wranglerArgs, ...args], { cwd: dir, env, input });
  try {
    const assets = options.assets ?? new URL('../runtime/', import.meta.url);
    // Keep the entry at its package path so esbuild can resolve sibling modules and package dependencies.
    const workerPath = fileURLToPath(new URL('worker.js', assets));
    await cp(fileURLToPath(new URL('migrations/', assets)), join(dir, 'migrations'), { recursive: true });
    await writeFile(join(dir, 'wrangler.json'), JSON.stringify({ name: state.id, account_id: state.accountId }), { mode: 0o600 });
    const dbName = `${state.id}-db`;
    const listDatabases = async () => JSON.parse((await wrangler(['d1', 'list', '--json'])).stdout) as Array<{ name: string; uuid: string }>;
    let database = (await listDatabases()).find(db => db.name === dbName);
    if (!database) {
      if (state.databaseId) throw new Error('The saved deployment database is missing. Refusing to replace it automatically.');
      try { await wrangler(['d1', 'create', dbName, '--update-config=false']); }
      catch (error) { if (!(await listDatabases()).some(db => db.name === dbName)) throw error; }
      database = (await listDatabases()).find(db => db.name === dbName);
    }
    if (!database?.uuid || (state.databaseId && database.uuid !== state.databaseId)) throw new Error('Database identity does not match the saved deployment. Refusing to continue.');
    await saveDeployment(store, state, { databaseId: database.uuid });
    const queueName = `${state.id}-events`;
    try { await wrangler(['queues', 'info', queueName]); }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes(`Queue "${queueName}" does not exist`)) throw error;
      try { await wrangler(['queues', 'create', queueName]); }
      catch (error) { try { await wrangler(['queues', 'info', queueName]); } catch { throw error; } }
    }
    await writeFile(join(dir, 'wrangler.json'), JSON.stringify(wranglerConfig(state, workerPath)), { mode: 0o600 });
    await wrangler(['d1', 'migrations', 'apply', 'DB', '--remote']);
    // First deploy creates Worker/Workflow bindings. No public administration route is used.
    let deployed;
    try { deployed = await wrangler(['deploy', '--keep-vars', '--no-autoconfig']); }
    catch (error) {
      if (!(error instanceof Error) || !/register (?:a )?workers\.dev subdomain/i.test(error.message)) throw error;
      throw new Error(`Cloudflare requires a workers.dev subdomain before Shrimp can deploy.\n\nTo fix:\n  1. Open Cloudflare onboarding:\n     https://dash.cloudflare.com/${encodeURIComponent(state.accountId)}/workers/onboarding\n  2. Register a workers.dev subdomain for this account.\n\nYour provisioning progress is saved.\n\nThen retry:\n  shrimp init`, { cause: error });
    }
    const urls = deployed.stdout.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/g);
    const url = urls?.find(value => new URL(value).hostname.startsWith(`${state.id}.`)) ?? state.url;
    if (!url || !new URL(url).hostname.startsWith(`${state.id}.`) || new URL(url).protocol !== 'https:') throw new Error('Wrangler did not report a deployment URL. Enable workers.dev for this account and rerun shrimp init.');
    await saveDeployment(store, state, { url });
    const response = await (options.fetch ?? fetch)(`${url}/health`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`Worker health validation failed (HTTP ${response.status}). Rerun shrimp init after checking the Cloudflare deployment.`);
    const health = await response.json() as { deploymentId?: string; ok?: boolean };
    if (health.deploymentId !== state.id || health.ok !== true) throw new Error('Worker health identity does not match this deployment. Refusing to configure the GitHub webhook.');
    return url;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Upload App secrets and register access only after infrastructure and installation are verified. */
export async function finalizeProvision(store: CredentialStore, state: Deployment, credentials: GitHubCredentials, repository: Repository, installationId: number, repositoryId: number, options: ProvisionOptions = {}) {
  const bound = await deploymentState(store, state.accountId, credentials.appId);
  if (bound.id !== state.id || !bound.databaseId || !bound.url) throw new Error('Deploy infrastructure before registering repositories.');
  const sql = registrationSql(repository, installationId, repositoryId);
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-finalize-'));
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: state.accountId, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
  const wrangler = (args: string[], input?: string) => (options.execute ?? run)('npx', [...wranglerArgs, ...args], { cwd: dir, env, input });
  try {
    await writeFile(join(dir, 'wrangler.json'), JSON.stringify(wranglerConfig(bound)), { mode: 0o600 });
    await wrangler(['secret', 'bulk'], JSON.stringify({ GITHUB_APP_ID: String(credentials.appId), GITHUB_PRIVATE_KEY: credentials.privateKey, GITHUB_WEBHOOK_SECRET: credentials.webhookSecret }));
    await wrangler(['d1', 'execute', 'DB', '--remote', '--command', sql]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
