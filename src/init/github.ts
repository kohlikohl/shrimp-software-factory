import { App } from '@octokit/app';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { GitHubCredentials } from '../auth/github.js';
import type { Repository } from './process.js';
import { DEFAULT_FACTORY_YAML } from '../runtime/config.js';

export interface GitHubClient { request(route: string, parameters?: Record<string, unknown>): Promise<{ data: any }> }
export interface GitHubApp { octokit: GitHubClient; getInstallationOctokit(id: number): Promise<GitHubClient> }
export const createApp = (credentials: GitHubCredentials): GitHubApp => new App({ appId: credentials.appId, privateKey: credentials.privateKey });
const status = (error: unknown) => (error as { status?: number })?.status;
export const labels = [
  { name: 'shrimp:ready', color: '0E8A16', description: 'Run the Shrimp software factory' },
  { name: 'shrimp:in-progress', color: '1D76DB', description: 'Factory run in progress' },
  { name: 'shrimp:review', color: 'FBCA04', description: 'Factory run ready for review' },
  { name: 'shrimp:blocked', color: 'D93F0B', description: 'Factory run blocked' },
  { name: 'shrimp:failed', color: 'D73A4A', description: 'Factory run needs attention' },
  { name: 'shrimp:done', color: '0E8A16', description: 'Factory run complete' },
];
export const defaultFactoryConfig = DEFAULT_FACTORY_YAML;

export async function prepareGitHub(app: GitHubApp, credentials: GitHubCredentials, repository: Repository) {
  const { owner, repo } = repository;
  let installation;
  try { installation = (await app.octokit.request('GET /repos/{owner}/{repo}/installation', { owner, repo })).data; }
  catch { throw new Error(`Install the GitHub App on ${repository.fullName}: https://github.com/apps/${credentials.slug}/installations/new, then rerun shrimp init.`); }
  const metadata = (await app.octokit.request('GET /app')).data;
  const settings = `https://github.com/settings/apps/${credentials.slug}`;
  const missing = [
    !metadata.events?.includes('issues') && 'Issues event subscription',
    installation.permissions?.issues !== 'write' && 'Issues: Read and write (installation permission)',
    installation.permissions?.contents !== 'write' && 'Contents: Read and write (installation permission)',
    installation.permissions?.pull_requests !== 'write' && 'Pull requests: Read and write (installation permission)',
  ].filter(Boolean);
  if (missing.length) {
    throw new Error([
      `GitHub App setup is incomplete for ${repository.fullName}.`,
      '',
      'Missing requirements:',
      ...missing.map(requirement => `  • ${requirement}`),
      '',
      'To fix:',
      '  1. Open the App General settings:',
      `     ${settings}`,
      '     Under Webhook, check Active and save changes.',
      '     GitHub hides event subscriptions when the webhook is inactive.',
      '     Early deliveries may fail until shrimp init uploads the App secrets.',
      '  2. Open Permissions & events:',
      `     ${settings}/permissions`,
      '     Under Repository permissions, set:',
      '     Issues → Read and write',
      '     Contents → Read and write',
      '     Pull requests → Read and write',
      '  3. Under Subscribe to events, select Issues, then save changes.',
      `  4. Approve any updated installation permissions for ${repository.fullName}.`,
      `     ${settings}/installations`,
      '     If approval is required, an installation owner must accept the request.',
      '',
      'Then retry:',
      '  shrimp init',
      '',
      'These settings require manual changes in GitHub; Shrimp cannot update them automatically.',
    ].join('\n'));
  }
  const client = await app.getInstallationOctokit(installation.id);
  const details = (await client.request('GET /repos/{owner}/{repo}', { owner, repo })).data;
  if (!Number.isSafeInteger(details.id) || details.id < 1) throw new Error('GitHub returned an invalid repository ID.');
  return { installationId: installation.id as number, repositoryId: details.id as number, client };
}
export function describeWebhook(value: string): string {
  try { const url = new URL(value); return `${url.origin}${url.pathname}`; }
  catch { return '[configured endpoint]'; }
}
export async function configureWebhook(app: GitHubApp, credentials: GitHubCredentials, url: string) {
  const hook = (await app.octokit.request('GET /app/hook/config')).data;
  if (hook.url && hook.url !== url && hook.url !== 'https://localhost.invalid/shrimp-webhook-disabled') {
    throw new Error(`The GitHub App already sends webhooks to ${describeWebhook(hook.url)}. Refusing to replace another deployment. Use a separate App or explicitly update its webhook URL in GitHub settings.`);
  }
  if (credentials.manifestWebhookUrl === url && hook.url === url) return true;
  try { await app.octokit.request('PATCH /app/hook/config', { url, content_type: 'json', insecure_ssl: '0', secret: credentials.webhookSecret }); }
  catch (error) {
    const code = status(error);
    const diagnostic = typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599 ? ` (GitHub HTTP ${code})` : '';
    throw new Error(`Could not configure the App webhook${diagnostic}.\n\nTo fix:\n  1. Open https://github.com/settings/apps/${credentials.slug}\n  2. Under General settings > Webhook, set ${url}\n  3. Use JSON content type if offered, check Active and save. Retain the original webhook secret.\n\nIf this fails again after the manual update, GitHub is still rejecting the API update; report the HTTP status above.\n\nThen retry:\n  shrimp init`, { cause: error });
  }
}
export async function configureRepository(client: GitHubClient, repository: Repository, cwd: string) {
  const { owner, repo } = repository;
  for (const label of labels) {
    try { await client.request('GET /repos/{owner}/{repo}/labels/{name}', { owner, repo, name: label.name }); }
    catch (error) {
      if (status(error) !== 404) throw error;
      try { await client.request('POST /repos/{owner}/{repo}/labels', { owner, repo, ...label }); }
      catch (error) { if (status(error) !== 422) throw error; await client.request('GET /repos/{owner}/{repo}/labels/{name}', { owner, repo, name: label.name }); }
    }
  }
  try { await writeFile(join(cwd, 'factory.yaml'), defaultFactoryConfig, { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
}
