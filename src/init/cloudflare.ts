import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import type { CredentialStore } from '../storage.js';
import type { GitHubCredentials } from '../auth/github.js';
import type { OpenAICredential } from '../auth/openai.js';
import { wranglerArgs } from '../auth/providers.js';
import { run, type Run, type Repository } from './process.js';
import { deploymentState, getBrowserAdminToken, saveDeployment, type Deployment } from './state.js';
import { progress } from './progress.js';

export function wranglerConfig(state: Deployment, workerPath = fileURLToPath(new URL('../runtime/worker.js', import.meta.url)), imagePath = fileURLToPath(new URL('../runtime/sandbox/Dockerfile', import.meta.url))) {
  return {
    name: state.id, account_id: state.accountId, main: workerPath, compatibility_date: '2026-04-01', workers_dev: true,
    // Preview Requests carry cancellation signals across Sandbox Durable Object RPC.
    compatibility_flags: ['nodejs_compat', 'enable_abortsignal_rpc'],
    vars: { DEPLOYMENT_ID: state.id },
    browser: { binding: 'BROWSER' },
    r2_buckets: [{ binding: 'ARTIFACTS', bucket_name: `${state.id}-artifacts` }],
    durable_objects: { bindings: [{ name: 'SANDBOX', class_name: 'Sandbox' }, { name: 'OPENAI_CREDENTIALS', class_name: 'OpenAICredentials' }] },
    migrations: [{ tag: 'v1-sandbox-oauth', new_sqlite_classes: ['Sandbox', 'OpenAICredentials'] }],
    containers: [{ class_name: 'Sandbox', image: imagePath, max_instances: 10, instance_type: 'standard-1' }],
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
export interface ProvisionOptions { execute?: Run; assets?: URL; fetch?: typeof fetch; log?: (message: string) => void }
function loggedWrangler(execute: Run, cwd: string, env: NodeJS.ProcessEnv, log: (message: string) => void) {
  return (args: string[], input?: string) => {
    const deploy = args[0] === 'deploy';
    const labels: Record<string, string> = {
      'd1 list': 'Checking Cloudflare D1 databases', 'd1 create': 'Creating D1 database',
      'queues info': 'Checking Cloudflare Queue', 'queues create': 'Creating Cloudflare Queue',
      'd1 migrations': 'Applying D1 migrations', 'secret bulk': 'Uploading runtime secrets (output hidden)',
      'd1 execute': 'Registering repository in D1',
      'r2 bucket': 'Provisioning private R2 browser artifacts',
    };
    const label = deploy ? 'Deploying Worker, Workflow and Sandbox image (Docker build/push may take several minutes)'
      : labels[args.slice(0, 2).join(' ')] ?? 'Running Cloudflare provisioning command';
    const pending = { stdout: '', stderr: '' };
    const output = (stream: 'stdout' | 'stderr', data: string) => {
      const lines = (pending[stream] + data).split(/[\r\n]/);
      pending[stream] = lines.pop() ?? '';
      for (const line of lines) {
        const clean = stripVTControlCharacters(line).trim();
        if (clean) log(`  ${clean}`);
      }
    };
    return progress(label, async () => {
      try {
        return await execute('npx', [...wranglerArgs, ...args], {
          cwd, env, input,
          // Stream only deployment/build output. Never attach this to secret uploads.
          ...(deploy && input === undefined ? { onOutput: output } : {}),
        });
      } finally {
        for (const stream of ['stdout', 'stderr'] as const) if (pending[stream]) output(stream, '\n');
      }
    }, log);
  };
}
export async function provision(store: CredentialStore, state: Deployment, options: ProvisionOptions = {}) {
  // Re-read the binding before any deployment, including callers holding stale metadata.
  const log = options.log ?? console.log;
  const current = await progress('Checking saved deployment binding', () => deploymentState(store, state.accountId), log);
  if (current.id !== state.id || current.appId !== state.appId) throw new Error('Deployment binding changed. Retry onboarding.');
  const execute = options.execute ?? run;
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-deploy-'));
  // Never read the consumer checkout's Wrangler config, .env files, or runtime source.
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: state.accountId, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
  const wrangler = loggedWrangler(execute, dir, env, log);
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
    const bucketName = `${state.id}-artifacts`;
    try {
      // Wrangler 4.169 lists labelled fields, not JSON. Match only complete name fields.
      const bucketExists = async () => stripVTControlCharacters((await wrangler(['r2', 'bucket', 'list'])).stdout)
        .split(/\r?\n/).some(line => /^\s*name:\s*(\S+)\s*$/.exec(line)?.[1] === bucketName);
      if (!await bucketExists()) {
        try { await wrangler(['r2', 'bucket', 'create', bucketName]); }
        catch (error) {
          // A concurrent init or a lost create response may already have created it.
          let exists = false;
          try { exists = await bucketExists(); } catch { /* Preserve the original create failure. */ }
          if (!exists) throw error;
        }
      }
      // This dedicated managed bucket stays private; never configure public R2 access.
      const lifecycle = join(dir, 'browser-lifecycle.json');
      await writeFile(lifecycle, JSON.stringify({ rules: [{ id: 'browser-artifacts-expiry', enabled: true, conditions: { prefix: 'browser/' }, deleteObjectsTransition: { condition: { type: 'Age', maxAge: 7 * 86400 } } }] }), { mode: 0o600 });
      await wrangler(['r2', 'bucket', 'lifecycle', 'set', bucketName, '--file', lifecycle, '--force']);
    } catch (error) {
      if (!(error instanceof Error) || !/\bbilling\b|\benable R2\b|\bR2 (?:is )?not enabled\b|\b10042\b/i.test(error.message)) throw error;
      throw new Error(`Cloudflare R2 must be enabled for private browser artifacts. Enabling R2 may require account billing setup outside Shrimp.\n\nTo fix:\n  1. Open https://dash.cloudflare.com/${encodeURIComponent(state.accountId)}/r2/overview and enable R2 for this account.\n  2. Review and accept any billing requirements in Cloudflare yourself; Shrimp does not purchase a plan.\n\nThen retry:\n  shrimp init`, { cause: error });
    }
    const imagePath = fileURLToPath(new URL('sandbox/Dockerfile', assets));
    await writeFile(join(dir, 'wrangler.json'), JSON.stringify(wranglerConfig(state, workerPath, imagePath)), { mode: 0o600 });
    await wrangler(['d1', 'migrations', 'apply', 'DB', '--remote']);
    // First deploy creates Worker/Workflow bindings. No public administration route is used.
    let deployed;
    try { deployed = await wrangler(['deploy', '--keep-vars', '--no-autoconfig']); }
    catch (error) {
      const paidPlanRequired = error instanceof Error && /\bpaid (?:workers )?(?:plan|subscription)\b|\bworkers paid\b/i.test(error.message);
      // Wrangler can omit the API error body and show only this endpoint. Do not
      // mistake that for proof of missing billing, but surface the prerequisite.
      const containersAccessFailed = error instanceof Error && /\/accounts\/[^/\s)]+\/containers\/me\b/i.test(error.message);
      if (paidPlanRequired || containersAccessFailed) {
        const title = paidPlanRequired ? 'Cloudflare Sandbox requires Workers Paid.' : 'Cloudflare Containers access check failed.';
        throw new Error(`${title}\n\nMissing requirements:\n  • Workers Paid plan ($5/month plus usage beyond included allowances).\n  • Containers access for Cloudflare account ${state.accountId}.\n\nTo fix:\n  1. Enable Workers Paid for this account (Workers & Pages > Plans):\n     https://dash.cloudflare.com/${encodeURIComponent(state.accountId)}/workers/plans\n     This is separate from a website's Free/Pro plan.\n  2. If Workers Paid is already active, check the selected account and renew permissions:\n     shrimp auth login cloudflare\n\nYour provisioning progress is saved.\n\nThen retry:\n  shrimp init`, { cause: error });
      }
      if (!(error instanceof Error) || !/register (?:a )?workers\.dev subdomain/i.test(error.message)) throw error;
      throw new Error(`Cloudflare requires a workers.dev subdomain before Shrimp can deploy.\n\nTo fix:\n  1. Open Cloudflare onboarding:\n     https://dash.cloudflare.com/${encodeURIComponent(state.accountId)}/workers/onboarding\n  2. Register a workers.dev subdomain for this account.\n\nYour provisioning progress is saved.\n\nThen retry:\n  shrimp init`, { cause: error });
    }
    const urls = deployed.stdout.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/g);
    const url = urls?.find(value => new URL(value).hostname.startsWith(`${state.id}.`)) ?? state.url;
    if (!url || !new URL(url).hostname.startsWith(`${state.id}.`) || new URL(url).protocol !== 'https:') throw new Error('Wrangler did not report a deployment URL. Enable workers.dev for this account and rerun shrimp init.');
    await saveDeployment(store, state, { url });
    const browserAdminToken = await getBrowserAdminToken(store, state, true);
    try { await wrangler(['secret', 'bulk'], JSON.stringify({ BROWSER_ADMIN_TOKEN: browserAdminToken })); }
    catch { throw new Error('Could not upload browser administration credentials. Rerun shrimp init to resume.'); }
    await progress(`Checking deployed Worker health at ${url}`, async () => {
      const response = await (options.fetch ?? fetch)(`${url}/health`, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`Worker health validation failed (HTTP ${response.status}). Rerun shrimp init after checking the Cloudflare deployment.`);
      const health = await response.json() as { deploymentId?: string; ok?: boolean };
      if (health.deploymentId !== state.id || health.ok !== true) throw new Error('Worker health identity does not match this deployment. Refusing to configure the GitHub webhook.');
    }, log);
    return url;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Transfer refresh ownership before upload, so local auth cannot race remote rotation.
 * A failed upload is resumable using the identical seed; completed transfers never
 * overwrite a remote seed on subsequent init runs. No network I/O under store lock. */
export async function provisionOpenAI(store: CredentialStore, state: Deployment, upload: (seed: string) => Promise<void>) {
  const prepare = async () => {
    const record = await store.get('openai');
    if (!record) return undefined; // Infrastructure-only callers may not have model auth yet.
    const binding = `${state.accountId}/${state.id}`;
    if (record.config?.remoteDeployment && record.config.remoteDeployment !== binding) throw new Error('OpenAI refresh is owned by another deployment. Use a separate authorization.');
    if (record.config?.remoteProvisioned === true) return undefined;
    const c = record.credentials as OpenAICredential | undefined;
    if (!c?.clientId || !c.accessToken || !c.refreshToken || !c.subject || !Number.isFinite(c.expiresAt) || !c.scopes?.includes('chatgpt.tokens.use.direct') || record.config?.modelAccessVerified !== true) throw new Error('Verify ChatGPT plan access with shrimp auth login openai before provisioning.');
    await store.set({ ...record, config: { ...record.config, remoteDeployment: binding } });
    // Omit identity token, email and machine identifiers from remote storage.
    return JSON.stringify({ clientId: c.clientId, accessToken: c.accessToken, refreshToken: c.refreshToken, expiresAt: c.expiresAt, scopes: c.scopes, subject: c.subject });
  };
  const seed = store.withLock ? await store.withLock('openai', prepare) : await prepare();
  if (!seed) return;
  try { await upload(seed); }
  catch { throw new Error('Could not provision OpenAI OAuth. Local refresh is paused to prevent token replay; rerun shrimp init to resume.'); }
  const complete = async () => {
    const record = await store.get('openai');
    if (record?.config?.remoteDeployment !== `${state.accountId}/${state.id}`) throw new Error('OpenAI refresh ownership changed during provisioning.');
    await store.set({ ...record, config: { ...record.config, remoteProvisioned: true } });
  };
  if (store.withLock) await store.withLock('openai', complete); else await complete();
}

/** Upload App secrets and register access only after infrastructure and installation are verified. */
export async function finalizeProvision(store: CredentialStore, state: Deployment, credentials: GitHubCredentials, repository: Repository, installationId: number, repositoryId: number, options: ProvisionOptions = {}) {
  const bound = await deploymentState(store, state.accountId, credentials.appId);
  if (bound.id !== state.id || !bound.databaseId || !bound.url) throw new Error('Deploy infrastructure before registering repositories.');
  const sql = registrationSql(repository, installationId, repositoryId);
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-finalize-'));
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: state.accountId, WRANGLER_SEND_METRICS: 'false', CI: 'true' };
  const wrangler = loggedWrangler(options.execute ?? run, dir, env, options.log ?? console.log);
  try {
    await writeFile(join(dir, 'wrangler.json'), JSON.stringify(wranglerConfig(bound)), { mode: 0o600 });
    await provisionOpenAI(store, bound, async seed => {
      await wrangler(['secret', 'bulk'], JSON.stringify({ OPENAI_OAUTH_SEED: seed }));
    });
    await wrangler(['secret', 'bulk'], JSON.stringify({ GITHUB_APP_ID: String(credentials.appId), GITHUB_PRIVATE_KEY: credentials.privateKey, GITHUB_WEBHOOK_SECRET: credentials.webhookSecret }));
    await wrangler(['d1', 'execute', 'DB', '--remote', '--command', sql]);
  } finally { await rm(dir, { recursive: true, force: true }); }
}
