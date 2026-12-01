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
export interface Issue { state: string; labels: Array<{ name: string }>; pull_request?: unknown; title?: string; body?: string | null }
export interface PullRequest { html_url: string; number: number; head: { ref: string; sha?: string }; base: { ref: string }; node_id?: string; draft?: boolean }

export class GitHub {
  private tokens = new Map<boolean | string, { value: string; expires: number }>();
  constructor(private readonly env: Env, private readonly repo: Repository, private readonly request: typeof fetch = (...args) => fetch(...args)) {}

  private async installationToken(write = false, gitOnly = false, signal?: AbortSignal): Promise<string> {
    const cacheKey = gitOnly ? `git:${write}` : write;
    const token = this.tokens.get(cacheKey);
    if (token && token.expires > Date.now() + 60_000) return token.value;
    const response = await this.request(`${API}/app/installations/${this.repo.installation_id}/access_tokens`, {
      method: 'POST', redirect: 'manual', signal: signal ?? AbortSignal.timeout(15_000), headers: this.headers(await appJwt(this.env.GITHUB_APP_ID, this.env.GITHUB_PRIVATE_KEY)),
      body: JSON.stringify({ repository_ids: [this.repo.repository_id], permissions: gitOnly
        ? { contents: write ? 'write' : 'read', metadata: 'read' }
        : { contents: write ? 'write' : 'read', issues: 'write', pull_requests: 'write', metadata: 'read' } }),
    });
    if (!response.ok) throw new GitHubError(response.status);
    const body = await response.json() as { token: string; expires_at: string };
    const expires = Date.parse(body.expires_at);
    if (typeof body.token !== 'string' || !Number.isFinite(expires) || expires <= Date.now()) throw new Error('Invalid installation token response');
    this.tokens.set(cacheKey, { value: body.token, expires });
    return body.token;
  }
  gitToken(write: boolean): Promise<string> { return this.installationToken(write, true); }
  private headers(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'shrimp-factory', 'Content-Type': 'application/json' };
  }
  private async call<T>(path: string, method = 'GET', body?: unknown, write = false, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const token = await this.installationToken(write, false, signal);
    signal?.throwIfAborted();
    const response = await this.request(`${API}${path}`, {
      method, signal: signal ?? AbortSignal.timeout(15_000), headers: this.headers(token), body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    if (!response.ok) throw new GitHubError(response.status);
    return (response.status === 204 ? undefined : await response.json()) as T;
  }
  private get path(): string { return `/repos/${encodeURIComponent(this.repo.owner)}/${encodeURIComponent(this.repo.name)}`; }
  issue(number: number): Promise<Issue> { return this.call(`${this.path}/issues/${number}`); }
  async metadata(): Promise<{ id: number; default_branch: string }> {
    const repo = await this.call<{ id: number; default_branch: string }>(this.path);
    if (repo.id !== this.repo.repository_id || !repo.default_branch) throw new Error('Repository identity mismatch');
    return repo;
  }
  async defaultBranch(): Promise<string> { return (await this.metadata()).default_branch; }
  async baseSnapshot(): Promise<{ branch: string; sha: string }> {
    const branch = await this.defaultBranch();
    const commit = await this.call<{ sha: string }>(`${this.path}/commits/${encodeURIComponent(branch)}`);
    if (!/^[0-9a-f]{40}$/i.test(commit.sha)) throw new Error('Invalid base commit');
    return { branch, sha: commit.sha };
  }
  async config(): Promise<string> { return this.readFile('factory.yaml', await this.defaultBranch()); }
  async readFile(path: string, ref: string): Promise<string> {
    const encodedPath = path.split('/').map(encodeURIComponent).join('/');
    const value = await this.call<unknown>(`${this.path}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`);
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
  async findPullRequest(branch: string, signal?: AbortSignal): Promise<PullRequest | undefined> {
    // Include closed/merged PRs: a retry must never create a replacement PR.
    for (let page = 1; ; page++) {
      const pulls = await this.call<PullRequest[]>(`${this.path}/pulls?state=all&head=${encodeURIComponent(`${this.repo.owner}:${branch}`)}&per_page=100&page=${page}`, 'GET', undefined, false, signal);
      const found = pulls.find(pr => pr.head.ref === branch);
      if (found) return found;
      if (pulls.length < 100) return undefined;
    }
  }
  async ensureDraftPullRequest(branch: string, snapshot: { sha: string; branch: string }, title: string, body: string): Promise<{ pr: PullRequest; headSha: string }> {
    if (!/^[0-9a-f]{40}$/i.test(snapshot.sha)) throw new Error('Invalid base commit');
    const signal = AbortSignal.timeout(20_000);
    const existing = await this.findPullRequest(branch, signal);
    const refPath = `${this.path}/git/ref/heads/${encodeURIComponent(branch)}`;
    const readHead = async (): Promise<string | undefined> => {
      let ref;
      try { ref = await this.call<{ object: { sha: string } }>(refPath, 'GET', undefined, false, signal); }
      catch (error) {
        if (error instanceof GitHubError && error.status === 404) return undefined;
        throw error;
      }
      if (!/^[0-9a-f]{40}$/i.test(ref.object?.sha)) throw new Error('Invalid branch commit');
      return ref.object.sha;
    };
    let headSha = await readHead();
    if (!headSha) {
      if (existing) throw new Error('Pull request branch is missing');
      const base = await this.call<{ tree: { sha: string } }>(`${this.path}/git/commits/${snapshot.sha}`, 'GET', undefined, false, signal);
      if (!/^[0-9a-f]{40}$/i.test(base.tree?.sha)) throw new Error('Invalid base tree');
      // Explicit identities and timestamp make retries produce the same Git object.
      const identity = { name: 'Shrimp Factory', email: 'shrimp-factory@users.noreply.github.com', date: '2000-01-01T00:00:00Z' };
      const commit = await this.call<{ sha: string }>(`${this.path}/git/commits`, 'POST', {
        message: 'Initialize factory draft', tree: base.tree.sha, parents: [snapshot.sha], author: identity, committer: identity,
      }, true, signal);
      if (!/^[0-9a-f]{40}$/i.test(commit.sha)) throw new Error('Invalid draft commit');
      try { await this.call(`${this.path}/git/refs`, 'POST', { ref: `refs/heads/${branch}`, sha: commit.sha }, true, signal); }
      catch (error) {
        // A concurrent creator or lost response must never cause a ref update.
        if (!await readHead()) throw error;
      }
      headSha = await readHead();
      if (!headSha) throw new Error('Draft branch is missing');
    }
    return { pr: existing ?? await this.ensurePullRequest(branch, snapshot.branch, title, body, true, signal), headSha };
  }
  async ensurePullRequest(branch: string, base: string, title: string, body: string, draft?: boolean, signal?: AbortSignal): Promise<PullRequest> {
    const existing = await this.findPullRequest(branch, signal);
    if (existing) return existing;
    try { return await this.call<PullRequest>(`${this.path}/pulls`, 'POST', { head: branch, base, title, body, ...(draft === undefined ? {} : { draft }) }, false, signal); }
    catch (error) {
      // A lost response or concurrent request may already have created the PR.
      const created = await this.findPullRequest(branch, signal);
      if (created) return created;
      throw error;
    }
  }
  updatePullRequest(number: number, title: string, body: string): Promise<PullRequest> {
    return this.call(`${this.path}/pulls/${number}`, 'PATCH', { title, body });
  }
  async markPullRequestReady(number: number): Promise<void> {
    const path = `${this.path}/pulls/${number}`;
    const pr = await this.call<PullRequest>(path);
    if (pr.draft === false) return;
    if (!pr.node_id) throw new Error('Missing pull request node ID');
    try {
      const result = await this.call<{ errors?: unknown[]; data?: { markPullRequestReadyForReview?: { pullRequest?: { isDraft: boolean } } } }>('/graphql', 'POST', {
        query: 'mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { isDraft } } }',
        variables: { id: pr.node_id },
      });
      if (result.errors?.length || result.data?.markPullRequestReadyForReview?.pullRequest?.isDraft !== false) throw new Error('Could not mark pull request ready');
    } catch (error) {
      if ((await this.call<PullRequest>(path)).draft === false) return;
      throw error;
    }
  }
  async upsertProgressComment(number: number, marker: string, body: string): Promise<number> {
    // One total deadline includes token exchange, pagination, writes, and lost-
    // response reconciliation. Reporting must not consume a Workflow timeout.
    const signal = AbortSignal.timeout(5_000);
    if (!marker) throw new Error('Progress marker is required');
    const progress = /^<!-- shrimp-factory:progress:([a-zA-Z0-9_-]+) -->$/.exec(marker);
    const legacy = progress ? new RegExp(`<!-- shrimp-factory:progress:${progress[1]}:\\d+ -->`) : undefined;
    const find = async (): Promise<{ id: number } | undefined> => {
      let previous: { id: number } | undefined;
      for (let page = 1; ; page++) {
        const comments = await this.call<Array<{ id: number; body: string; user?: { type?: string } }>>(`${this.path}/issues/${number}/comments?per_page=100&page=${page}`, 'GET', undefined, false, signal);
        const found = comments.find(comment => comment.user?.type === 'Bot' && comment.body.includes(marker));
        if (found) return found;
        // Upgrade an existing run in place, reusing its latest legacy comment.
        for (const comment of comments) {
          if (comment.user?.type === 'Bot' && legacy?.test(comment.body)) previous = comment;
        }
        if (comments.length < 100) return previous;
      }
    };
    const content = { body: `${marker}\n${body}` };
    const existing = await find();
    if (existing) {
      await this.call(`${this.path}/issues/comments/${existing.id}`, 'PATCH', content, false, signal);
      return existing.id;
    }
    try { return (await this.call<{ id: number }>(`${this.path}/issues/${number}/comments`, 'POST', content, false, signal)).id; }
    catch (error) {
      // Reconcile before allowing the caller to retry a potentially persisted POST.
      const created = await find();
      if (!created) throw error;
      await this.call(`${this.path}/issues/comments/${created.id}`, 'PATCH', content, false, signal);
      return created.id;
    }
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
