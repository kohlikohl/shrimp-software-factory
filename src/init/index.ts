import type { CredentialStore } from '../storage.js';
import type { GitHubCredentials } from '../auth/github.js';
import { confirm } from '@inquirer/prompts';
import open from 'open';
import { deploymentState, saveDeployment } from './state.js';
import { provision, type ProvisionOptions } from './cloudflare.js';
import { configureRepository, configureWebhook, createApp, describeWebhook, prepareGitHub, type GitHubApp } from './github.js';
import { type Repository } from './process.js';

export { detectRepository } from './process.js';
export interface OnboardingOptions extends ProvisionOptions {
  cwd?: string;
  app?: GitHubApp;
  log?: (message: string) => void;
  confirmWebhook?: (settingsUrl: string) => Promise<void>;
}
export async function onboard(store: CredentialStore, repository: Repository, options: OnboardingOptions = {}) {
  const log = options.log ?? console.log;
  const accountId = (await store.get('cloudflare'))?.config?.accountId;
  const credentials = (await store.get('github'))?.credentials as GitHubCredentials | undefined;
  if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(accountId)) throw new Error('Select a Cloudflare account before provisioning.');
  if (!credentials?.appId || !credentials.privateKey || !credentials.webhookSecret) throw new Error('Authenticate the GitHub App before provisioning.');
  const app = options.app ?? createApp(credentials);
  const access = await prepareGitHub(app, credentials, repository);
  const state = await deploymentState(store, accountId, credentials.appId);
  const hook = (await app.octokit.request('GET /app/hook/config')).data;
  if (hook.url && hook.url !== 'https://localhost.invalid/shrimp-webhook-disabled' && hook.url !== `${state.url}/webhooks/github`) {
    throw new Error(`This GitHub App already has webhook URL ${describeWebhook(hook.url)}. Refusing to replace another deployment; use a separate App.`);
  }
  log(`Provisioning ${state.id} in your Cloudflare account. Rerun shrimp init to resume if interrupted.`);
  const url = await provision(store, state, credentials, repository, access.installationId, access.repositoryId, options);
  const webhookUrl = `${url}/webhooks/github`;
  await configureWebhook(app, credentials, webhookUrl);
  if (state.webhookConfirmedUrl !== webhookUrl) {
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
  await configureRepository(access.client, repository, repository.root ?? options.cwd ?? process.cwd());
  log(`Shrimp deployed: ${url}\nRepository registered: ${repository.fullName}\nCommit and push factory.yaml (existing files were preserved).\nFirst run: add shrimp:ready to an open issue after pushing factory.yaml to the default branch.\nChatGPT refresh credentials remain local; no OpenAI credentials are uploaded because this runtime does not execute model calls yet.`);
  return { url, deploymentId: state.id };
}
