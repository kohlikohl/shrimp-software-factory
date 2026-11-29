import { createServer, type Server } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { App } from '@octokit/app';
import open from 'open';
import { input, select } from '@inquirer/prompts';
import type { AuthProvider, AuthStatus } from './types.js';
import type { CredentialStore } from '../storage.js';

export type GitHubCredentials = { appId: number; privateKey: string; webhookSecret: string; slug: string };
type ManifestResponse = { id: number; pem: string; webhook_secret: string; slug: string; html_url: string };
export function createGitHubManifest() {
  return {
    name: 'Shrimp Software Factory',
    url: 'https://github.com',
    description: 'Private GitHub App for Shrimp Software Factory',
    public: false,
    // Keep hooks enabled so GitHub applies the Issues subscription at creation.
    // The reserved .invalid domain cannot receive deliveries before init deploys
    // the real endpoint. Early ping/events may fail; init still confirms Active
    // only after replacing this placeholder with the healthy deployment URL.
    hook_attributes: { url: 'https://localhost.invalid/shrimp-webhook-disabled', active: true },
    default_permissions: { metadata: 'read', issues: 'write', contents: 'read' },
    default_events: ['issues'],
  };
}

export function callbackServer(state: string, manifest: Record<string, unknown>): Promise<{ server: Server; url: string; result: Promise<string> }> {
  return new Promise((resolve, reject) => {
    let complete!: (code: string) => void;
    let fail!: (error: Error) => void;
    const result = new Promise<string>((res, rej) => { complete = res; fail = rej; });
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/start') {
        const action = `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`;
        const serialized = JSON.stringify(manifest).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><html><body><p>Continue to GitHub to register your private Shrimp app.</p><form method="post" action="${action}"><input type="hidden" name="manifest" value="${serialized}"><button>Continue to GitHub</button></form><script>document.forms[0].submit()</script></body></html>`);
        return;
      }
      if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const returnedState = url.searchParams.get('state') ?? '';
      const a = Buffer.from(returnedState); const b = Buffer.from(state);
      if (a.length !== b.length || !timingSafeEqual(a, b)) { res.writeHead(400, { 'content-type': 'text/plain' }).end('Invalid state. Close this tab and retry Shrimp authentication.'); fail(new Error('GitHub callback state validation failed.')); return; }
      const code = url.searchParams.get('code');
      if (!code) { res.writeHead(400, { 'content-type': 'text/plain' }).end('GitHub did not return a registration code.'); fail(new Error('GitHub did not return a registration code.')); return; }
      res.writeHead(200, { 'content-type': 'text/plain' }).end('GitHub app registration received. You may return to Shrimp.'); complete(code);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); reject(new Error('Could not start local GitHub callback server.')); return; }
      const baseUrl = `http://127.0.0.1:${address.port}`;
      manifest.redirect_url = `${baseUrl}/callback`;
      resolve({ server, url: baseUrl, result });
    });
  });
}

export class GitHubProvider implements AuthProvider {
  readonly id = 'github' as const;
  constructor(private store: CredentialStore) {}
  private async app() {
    const record = await this.store.get(this.id);
    const c = record?.credentials as GitHubCredentials | undefined;
    if (!c?.appId || !c.privateKey || !c.webhookSecret) return undefined;
    return { app: new App({ appId: c.appId, privateKey: c.privateKey }), credentials: c, installationId: record?.config?.installationId as number | undefined };
  }
  async validate(): Promise<boolean> {
    try {
      const current = await this.app(); if (!current?.installationId) return false;
      const octokit = await current.app.getInstallationOctokit(current.installationId);
      await octokit.request('GET /installation/repositories', { per_page: 1 });
      return true;
    } catch { return false; }
  }
  async status(): Promise<AuthStatus> { const authenticated = await this.validate(); return { provider: this.id, authenticated, detail: authenticated ? 'GitHub App installation verified' : 'GitHub App not fully installed or access needs attention' }; }
  async authenticate(): Promise<void> {
    let current = await this.app();
    if (!current) {
      const state = randomBytes(32).toString('hex');
      const local = await callbackServer(state, createGitHubManifest());
      const timer = setTimeout(() => local.server.close(), 10 * 60_000);
      let timeout: NodeJS.Timeout | undefined;
      try {
        console.log('Opening browser for GitHub App registration...');
        await open(`${local.url}/start`);
        let code: string;
        try { code = await Promise.race([local.result, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('GitHub registration timed out. Run `shrimp auth login github` to retry.')), 10 * 60_000); })]); }
        finally { clearTimeout(timer); if (timeout) clearTimeout(timeout); local.server.close(); }
        const response = await fetch(`https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST', headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
        if (!response.ok) throw new Error(`GitHub App registration exchange failed (HTTP ${response.status}). Retry authentication; registration codes expire after one hour.`);
        const data = await response.json() as ManifestResponse;
        if (!data.id || !data.pem || !data.webhook_secret || !data.slug) throw new Error('GitHub returned incomplete App credentials; retry registration.');
        const credentials: GitHubCredentials = { appId: data.id, privateKey: data.pem, webhookSecret: data.webhook_secret, slug: data.slug };
        // Persist the app immediately, so failure during installation can resume without registering another App.
        await this.store.set({ provider: this.id, credentials });
        current = { app: new App({ appId: data.id, privateKey: data.pem }), credentials, installationId: undefined };
      } catch (error) { local.server.close(); throw error; }
    }
    if (!current.installationId || !await this.validate()) {
      const installUrl = `https://github.com/apps/${encodeURIComponent(current.credentials.slug)}/installations/new`;
      console.log('Opening GitHub App installation. Select the repositories Shrimp should access.');
      await open(installUrl);
      await input({ message: 'After installing the app on the selected repositories, press Enter to verify access' });
      const installations = await current.app.octokit.request('GET /app/installations');
      const candidates = installations.data;
      if (!candidates.length) throw new Error('No installation found. Install the Shrimp app on at least one repository, then retry.');
      const preferred = candidates.length === 1 ? candidates[0] : candidates[await select({ message: 'Select the GitHub account installation to use', choices: candidates.map((item, index) => ({ name: `${item.account?.login ?? 'GitHub account'} (${item.target_type})`, value: index })) })];
      const octokit = await current.app.getInstallationOctokit(preferred.id);
      try { await octokit.request('GET /installation/repositories', { per_page: 1 }); }
      catch { throw new Error('GitHub installation was found, but repository access could not be verified. Check app permissions and selected repositories.'); }
      await this.store.set({ provider: this.id, credentials: current.credentials, config: { installationId: preferred.id } });
      console.log(`✓ GitHub App installation verified (${preferred.account?.login ?? 'account'}).`);
    }
    if (!await this.validate()) throw new Error('GitHub App credentials could not be validated. Check installation access and retry.');
  }
  async logout(): Promise<void> { await this.store.remove(this.id); }
}
