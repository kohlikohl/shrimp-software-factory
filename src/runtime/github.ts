import type { Env, Repository } from './types.js';
import { ConfigError } from './config.js';

const API = 'https://api.github.com';
const encoder = new TextEncoder();
function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
function der(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
  const length = content.length;
  const prefix = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
  return new Uint8Array([tag, ...prefix, ...content]);
}
export async function appJwt(appId: string, pem: string, now = Date.now()): Promise<string> {
  if (!/^\d+$/.test(appId)) throw new Error('Invalid GitHub App ID');
  let bytes = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\s/g, '')), c => c.charCodeAt(0));
  // GitHub's generated PEM is usually PKCS#1; Web Crypto accepts PKCS#8.
  if (pem.includes('BEGIN RSA PRIVATE KEY')) {
    const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
    bytes = der(0x30, new Uint8Array([0x02, 0x01, 0x00, ...algorithm, ...der(0x04, bytes)]));
  }
  const key = await crypto.subtle.importKey('pkcs8', bytes, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const seconds = Math.floor(now / 1000);
  const content = `${base64url(encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))}.${base64url(encoder.encode(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: appId })))}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(content));
  return `${content}.${base64url(new Uint8Array(signature))}`;
}

export class GitHubError extends Error {
  constructor(public readonly status: number) { super(`GitHub API returned ${status}`); }
}
export interface Issue { state: string; labels: Array<{ name: string }>; pull_request?: unknown }

export class GitHub {
  private token?: { value: string; expires: number };
  constructor(private readonly env: Env, private readonly repo: Repository, private readonly request: typeof fetch = (...args) => fetch(...args)) {}

  private async installationToken(): Promise<string> {
    if (this.token && this.token.expires > Date.now() + 60_000) return this.token.value;
    const response = await this.request(`${API}/app/installations/${this.repo.installation_id}/access_tokens`, {
      method: 'POST', redirect: 'manual', headers: this.headers(await appJwt(this.env.GITHUB_APP_ID, this.env.GITHUB_PRIVATE_KEY)),
      body: JSON.stringify({ repository_ids: [this.repo.repository_id], permissions: { contents: 'read', issues: 'write', metadata: 'read' } }),
    });
    if (!response.ok) throw new GitHubError(response.status);
    const body = await response.json() as { token: string; expires_at: string };
    const expires = Date.parse(body.expires_at);
    if (typeof body.token !== 'string' || !Number.isFinite(expires) || expires <= Date.now()) throw new Error('Invalid installation token response');
    this.token = { value: body.token, expires };
    return body.token;
  }
  private headers(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'shrimp-factory', 'Content-Type': 'application/json' };
  }
  private async call<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await this.request(`${API}${path}`, {
      method, headers: this.headers(await this.installationToken()), body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    if (!response.ok) throw new GitHubError(response.status);
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
  private get path(): string { return `/repos/${encodeURIComponent(this.repo.owner)}/${encodeURIComponent(this.repo.name)}`; }
  issue(number: number): Promise<Issue> { return this.call(`${this.path}/issues/${number}`); }
  async config(): Promise<string> {
    const repo = await this.call<{ id: number; default_branch: string }>(this.path);
    if (repo.id !== this.repo.repository_id || !repo.default_branch) throw new Error('Repository identity mismatch');
    const value = await this.call<unknown>(`${this.path}/contents/factory.yaml?ref=${encodeURIComponent(repo.default_branch)}`);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError('Invalid factory.yaml response');
    const file = value as Record<string, unknown>;
    if (file.type !== 'file' || file.encoding !== 'base64' || !Number.isSafeInteger(file.size)
      || (file.size as number) < 0 || (file.size as number) > 64 * 1024
      || typeof file.content !== 'string' || file.content.length > 100_000) throw new ConfigError('Invalid factory.yaml response');
    try {
      const bytes = Uint8Array.from(atob(file.content.replace(/\s/g, '')), c => c.charCodeAt(0));
      // Do not trust the metadata size alone to enforce the content limit.
      if (bytes.byteLength > 64 * 1024) throw new ConfigError('factory.yaml exceeds 64 KiB');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch { throw new ConfigError('Invalid factory.yaml content'); }
  }
  async ensureComment(number: number, marker: string, body: string): Promise<void> {
    // Paginate: the marker may no longer be among the most recent 100 comments.
    for (let page = 1; ; page++) {
      const comments = await this.call<Array<{ body: string; user?: { type?: string } }>>(`${this.path}/issues/${number}/comments?per_page=100&page=${page}`);
      if (comments.some(comment => comment.user?.type === 'Bot' && comment.body.includes(marker))) return;
      if (comments.length < 100) break;
    }
    await this.call(`${this.path}/issues/${number}/comments`, 'POST', { body: `${marker}\n${body}` });
  }
  async addLabel(number: number, label: string): Promise<void> {
    await this.call(`${this.path}/issues/${number}/labels`, 'POST', { labels: [label] });
  }
  async removeLabel(number: number, label: string): Promise<void> {
    try { await this.call(`${this.path}/issues/${number}/labels/${encodeURIComponent(label)}`, 'DELETE'); }
    catch (error) { if (!(error instanceof GitHubError && error.status === 404)) throw error; }
  }
}
