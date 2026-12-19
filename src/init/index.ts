import type { CredentialStore } from '../storage.js';
import { GitHubProvider, type GitHubCredentials } from '../auth/github.js';
import { confirm } from '@inquirer/prompts';
import open from 'open';
import { deploymentState, saveDeployment } from './state.js';
import { provision, finalizeProvision, type ProvisionOptions } from './cloudflare.js';
import { configureRepository, configureWebhook, createApp, describeWebhook, prepareGitHub, type GitHubApp } from './github.js';
import { type Repository } from './process.js';
import { progress } from './progress.js';

export { detectRepository } from './process.js';
export interface OnboardingOptions extends ProvisionOptions {
  cwd?: string;
  app?: GitHubApp;
  confirmWebhook?: (settingsUrl: string) => Promise<void>;
  authenticateGitHub?: (webhookUrl: string) => Promise<void>;
}
export async function onboard(store: CredentialStore, repository: Repository, options: OnboardingOptions = {}) {
  const log = options.log ?? console.log;
  const accountId = (await store.get('cloudflare'))?.config?.accountId;
  let credentials = (await store.get('github'))?.credentials as GitHubCredentials | undefined;
  if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(accountId)) throw new Error('Select a Cloudflare account before provisioning.');
  // A saved binding must be checked before redeploying or replacing any secrets.
  let state = await deploymentState(store, accountId, credentials?.appId);
  if (credentials?.appId) {
    const existingApp = options.app ?? createApp(credentials);
    const hook = (await existingApp.octokit.request('GET /app/hook/config')).data;
    if (hook.url && hook.url !== 'https://localhost.invalid/shrimp-webhook-disabled' && hook.url !== `${state.url}/webhooks/github`) {
      throw new Error(`This GitHub App already has webhook URL ${describeWebhook(hook.url)}. Refusing to replace another deployment; use a separate App.`);
    }
  } else if (state.appId !== undefined) {
    throw new Error('This deployment is bound to an existing GitHub App. Restore its credentials before rerunning shrimp init; refusing to create a replacement App.');
  }
  log(`Provisioning ${state.id} in your Cloudflare account. Rerun shrimp init to resume if interrupted.`);
  log('Sandbox deployment requires Workers Paid ($5/month plus usage beyond included allowances), enabled R2, Browser Run access, and a running Docker daemon. The first image build/push can take several minutes.');
  const url = await provision(store, state, options);
  const webhookUrl = `${url}/webhooks/github`;
  if (options.authenticateGitHub) await options.authenticateGitHub(webhookUrl);
  else if (!options.app) {
    const provider = new GitHubProvider(store);
    if (!await provider.validate()) await provider.authenticate({ webhookUrl });
  }
  credentials = (await store.get('github'))?.credentials as GitHubCredentials | undefined;
  if (!credentials?.appId || !credentials.privateKey || !credentials.webhookSecret) throw new Error('Authenticate the GitHub App before finalizing deployment.');
  state = await deploymentState(store, accountId, credentials.appId);
  const app = options.app ?? createApp(credentials);
  const access = await progress('Checking GitHub App installation and repository permissions', () => prepareGitHub(app, credentials, repository), log);
  const manifestConfigured = await progress('Configuring GitHub webhook', () => configureWebhook(app, credentials, webhookUrl), log);
  await finalizeProvision(store, state, credentials, repository, access.installationId, access.repositoryId, options);
  if (!manifestConfigured && state.webhookConfirmedUrl !== webhookUrl) {
    const settingsUrl = `https://github.com/settings/apps/${credentials.slug}`;
    log(`Webhook endpoint configured: ${webhookUrl}\nGitHub does not expose webhook activation through its App API. In General settings > Webhook, check “Active” and save to finish setup.`);
    if (options.confirmWebhook) await options.confirmWebhook(settingsUrl);
    else {
      await open(settingsUrl);
      if (!await confirm({ message: 'Is Active checked and saved under General settings > Webhook?', default: false })) {
        throw new Error('Webhook activation is required. Check Active under General settings > Webhook in GitHub App settings and save, then rerun shrimp init to resume.');
      }
    }
    await saveDeployment(store, state, { webhookConfirmedUrl: webhookUrl });
  }
  await progress('Preparing repository labels and factory.yaml', () => configureRepository(access.client, repository, repository.root ?? options.cwd ?? process.cwd()), log);
  log(`Shrimp deployed: ${url}\nRepository registered: ${repository.fullName}\nCommit and push factory.yaml (existing files were preserved).\nFirst run: add shrimp:ready to an open issue after pushing factory.yaml to the default branch.\nChatGPT OAuth refresh is managed by a private, serialized deployment credential broker when model authentication is configured. Agents receive only expiring access tokens; no API key or second login is required.`);
  log('Browser infrastructure: run shrimp browser smoke to verify the built-in fixture. To prepare this application, tell your agent: Execute shrimp install visual-verification and follow the prompt. Application-level browser QA is not enabled automatically.');
  return { url, deploymentId: state.id };
}
