import { createServer, type Server } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import open from 'open';
import type { AuthProvider, AuthStatus } from './types.js';
import type { CredentialStore } from '../storage.js';
import { FileConfigStore } from '../storage.js';

export type OpenAICredential = { clientId: string; extAgentHostId: string; idToken: string; accessToken: string; refreshToken: string; expiresAt: number; scopes: string[]; subject: string; email?: string };
type TokenResponse = { access_token?: string; refresh_token?: string; id_token?: string; expires_in?: number; scope?: string; token_type?: string };
const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const requiredScope = 'chatgpt.tokens.use.direct';
const jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));

export async function verifyIdentityToken(token: string, clientId: string, nonce?: string, expectedSubject?: string) {
  const { payload } = await jwtVerify(token, jwks, { issuer, audience: clientId, ...(nonce ? { nonce } : {}) });
  if (typeof payload.sub !== 'string' || !payload.sub || (expectedSubject && payload.sub !== expectedSubject)) throw new Error('OpenAI identity did not match the authorized account.');
  return { subject: payload.sub, email: typeof payload.email === 'string' ? payload.email : undefined };
}

export function callbackListener(state: string): Promise<{ server: Server; redirectUri: string; callback: Promise<URL> }> {
  return new Promise((resolve, reject) => {
    let resolveCallback!: (url: URL) => void; let rejectCallback!: (error: Error) => void;
    const callback = new Promise<URL>((res, rej) => { resolveCallback = res; rejectCallback = rej; });
    callback.catch(() => {});
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || url.pathname !== '/auth/callback') { res.writeHead(404).end(); return; }
      const returnedState = url.searchParams.get('state') ?? '';
      const actual = Buffer.from(returnedState); const expected = Buffer.from(state);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) { res.writeHead(400, { 'content-type': 'text/plain' }).end('Sign-in state mismatch. Return to Shrimp and retry.'); rejectCallback(new Error('OpenAI callback state validation failed.')); return; }
      res.writeHead(url.searchParams.has('error') ? 400 : 200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(url.searchParams.has('error') ? 'OpenAI authorization was not completed. You may close this tab.' : 'OpenAI sign-in received. You may return to Shrimp.');
      resolveCallback(url);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') { server.close(); reject(new Error('Could not start the local OpenAI callback listener.')); return; }
      resolve({ server, redirectUri: `http://127.0.0.1:${addr.port}/auth/callback`, callback });
    });
  });
}
function pkce() { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; }
async function postToken(form: Record<string, string>, operation: string): Promise<TokenResponse> {
  let response: Response;
  try { response = await fetch(`${issuer}/api/accounts/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) }); }
  catch { throw new Error(`Could not reach OpenAI during ${operation}. Check your connection and retry.`); }
  if (!response.ok) throw new Error(`OpenAI ${operation} failed (HTTP ${response.status}). Reauthenticate and retry.`);
  try { return await response.json() as TokenResponse; } catch { throw new Error(`OpenAI returned an invalid response during ${operation}.`); }
}
function scopesFrom(response: TokenResponse, fallback?: string[]) { return typeof response.scope === 'string' ? response.scope.split(/\s+/).filter(Boolean) : fallback ?? []; }
function checkTokenResponse(response: TokenResponse) {
  if (!response.access_token || !response.refresh_token || !response.id_token || typeof response.expires_in !== 'number' || response.token_type?.toLowerCase() !== 'bearer') throw new Error('OpenAI returned incomplete authentication credentials. Retry sign-in.');
}

export class OpenAIProvider implements AuthProvider {
  readonly id = 'openai' as const;
  constructor(private store: CredentialStore, private config = new FileConfigStore()) {}
  private async readCredential(): Promise<OpenAICredential | undefined> { return (await this.store.get(this.id))?.credentials as OpenAICredential | undefined; }
  private async refresh(credential: OpenAICredential): Promise<OpenAICredential> {
    const response = await postToken({ grant_type: 'refresh_token', client_id: credential.clientId, refresh_token: credential.refreshToken, resource }, 'token refresh');
    if (!response.access_token || !response.refresh_token || typeof response.expires_in !== 'number') throw new Error('OpenAI token refresh returned incomplete credentials. Please sign in again.');
    const scopes = scopesFrom(response, credential.scopes);
    if (!scopes.includes(requiredScope)) throw new Error('ChatGPT plan-use permission is no longer granted. Run `shrimp auth login openai` to reconnect.');
    let idToken = credential.idToken;
    let identity = { subject: credential.subject, email: credential.email };
    if (response.id_token) { identity = await verifyIdentityToken(response.id_token, credential.clientId, undefined, credential.subject); idToken = response.id_token; }
    const updated = { ...credential, ...identity, idToken, accessToken: response.access_token, refreshToken: response.refresh_token, expiresAt: Date.now() + response.expires_in * 1000, scopes };
    await this.store.set({ provider: this.id, credentials: updated, config: { modelAccessVerified: (await this.store.get(this.id))?.config?.modelAccessVerified === true } });
    return updated;
  }
  private async validCredential(): Promise<OpenAICredential | undefined> {
    const readOrRefresh = async () => {
      let credential = await this.readCredential();
      if (!credential || !credential.clientId || !credential.extAgentHostId || !credential.refreshToken || !credential.subject) return undefined;
      if (!credential.scopes.includes(requiredScope)) return undefined;
      // Once transferred, the Durable Object exclusively owns rotating refresh tokens.
      if ((await this.store.get(this.id))?.config?.remoteDeployment) return credential;
      if (credential.expiresAt <= Date.now() + 60_000) credential = await this.refresh(credential);
      return credential;
    };
    return this.store.withLock ? this.store.withLock(this.id, readOrRefresh) : readOrRefresh();
  }
  async validate(): Promise<boolean> {
    try { const c = await this.validCredential(); const record = await this.store.get(this.id); return Boolean(c && record?.config?.modelAccessVerified === true); }
    catch { return false; }
  }
  async status(): Promise<AuthStatus> {
    try {
      const record = await this.store.get(this.id);
      if (record?.config?.remoteDeployment) return { provider: this.id, authenticated: record.config.remoteProvisioned === true, detail: record.config.remoteProvisioned === true ? 'ChatGPT refresh managed by deployed credential broker (remote health not checked)' : 'ChatGPT transfer pending; rerun shrimp init' };
      const c = await this.validCredential(); const verified = (await this.store.get(this.id))?.config?.modelAccessVerified === true; return { provider: this.id, authenticated: Boolean(c && verified), detail: c ? (verified ? `ChatGPT plan access verified${c.email ? ` (${c.email})` : ''}` : 'Sign-in saved; model access verification is pending') : 'Not authenticated or authorization expired' };
    }
    catch { return { provider: this.id, authenticated: false, detail: 'Credentials expired, revoked, or need reauthentication' }; }
  }
  private async verifyModelAccess(credential: OpenAICredential): Promise<void> {
    console.log('Checking available ChatGPT models and sending one minimal, non-stored verification request. This uses a small amount of plan usage.');
    const headers = { authorization: `Bearer ${credential.accessToken}` };
    const modelsResponse = await fetch('https://api.openai.com/v1/models', { headers });
    if (!modelsResponse.ok) throw new Error(`OpenAI model access check failed (HTTP ${modelsResponse.status}). Confirm ChatGPT plan access and retry.`);
    let models: { models?: Array<{ slug?: string; visibility?: string }> };
    try { models = await modelsResponse.json() as typeof models; } catch { throw new Error('OpenAI model access check returned an invalid response.'); }
    const model = models.models?.find(item => item.visibility === 'list' && item.slug)?.slug;
    if (!model) throw new Error('No ChatGPT plan models are available to this account. Check plan access and retry.');
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 45_000);
    try {
      const response = await fetch('https://api.openai.com/v1/responses', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ model, input: [{ role: 'user', content: 'Say exactly: OK.' }], store: false, stream: true }), signal: controller.signal });
      if (!response.ok || !response.body) {
        let code: string | undefined;
        try { const body = await response.clone().json() as { error?: { code?: unknown; type?: unknown } }; const value = body.error?.code ?? body.error?.type; if (typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value)) code = value; } catch { /* Keep provider error output secret-safe. */ }
        throw new Error(`OpenAI inference check failed (HTTP ${response.status}${code ? `, ${code}` : ''}). Confirm model access and retry.`);
      }
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = ''; let completed = false;
      while (true) {
        const { done, value } = await reader.read(); if (done) break; buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
        for (const line of lines) if (line.startsWith('data: ')) { const text = line.slice(6); if (text === '[DONE]') continue; let event: { type?: string; response?: { error?: { code?: string } } }; try { event = JSON.parse(text) as typeof event; } catch { continue; }
          if (event.type === 'response.failed') throw new Error(`OpenAI inference request failed${event.response?.error?.code ? ` (${event.response.error.code})` : ''}. Check plan access and retry.`);
          if (event.type === 'response.completed') completed = true;
        }
      }
      if (!completed) throw new Error('OpenAI inference stream ended before completion. Retry authentication validation.');
    } catch (error) { if (error instanceof Error && (error.message.startsWith('OpenAI ') || error.message.startsWith('OpenAI inference'))) throw error; throw new Error('OpenAI model access verification failed. Check network access and retry.'); }
    finally { clearTimeout(timeout); }
  }
  async authenticate(options?: { force?: boolean }): Promise<void> {
    const managed = (await this.store.get(this.id))?.config;
    if (managed?.remoteDeployment) {
      if (options?.force) throw new Error('OpenAI refresh is managed by the deployed broker. Reauthorization requires coordinated remote credential recovery; refusing a second rotating-token owner.');
      if (managed.remoteProvisioned !== true) throw new Error('OpenAI transfer is pending. Rerun shrimp init to resume.');
      return;
    }
    let credential: OpenAICredential | undefined;
    try { credential = await this.validCredential(); } catch { credential = undefined; }
    if (credential && !options?.force) {
      try { await this.verifyModelAccess(credential); const record = await this.store.get(this.id); await this.store.set({ provider: this.id, credentials: credential, config: { ...record?.config, modelAccessVerified: true } }); return; }
      catch (error) { if (!(error instanceof Error) || !/HTTP 401|HTTP 403/.test(error.message)) throw error; credential = undefined; }
    }
    const saved = await this.readCredential();
    const extAgentHostId = await this.config.getOrCreateHostId();
    const state = randomBytes(32).toString('base64url'); const nonce = randomBytes(32).toString('base64url'); const { verifier, challenge } = pkce();
    const listener = await callbackListener(state); const timeout = setTimeout(() => listener.server.close(), 10 * 60_000); let callbackTimeout: NodeJS.Timeout | undefined;
    try {
      const params = new URLSearchParams({ client_id: saved?.clientId ?? 'dynamic_agent_client', ext_agent_host_id: extAgentHostId, response_type: 'code', redirect_uri: listener.redirectUri, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct', resource, state, nonce, code_challenge_method: 'S256', code_challenge: challenge });
      if (saved?.clientId) params.set('id_token_hint', saved.idToken); else params.set('agent_name_hint', 'Shrimp Software Factory');
      console.log('Opening browser for Sign in with ChatGPT...');
      await open(`${issuer}/api/accounts/authorize?${params.toString()}`);
      let callback: URL;
      try { callback = await Promise.race([listener.callback, new Promise<never>((_, reject) => { callbackTimeout = setTimeout(() => reject(new Error('OpenAI sign-in timed out. Run `shrimp auth login openai` to retry.')), 10 * 60_000); })]); }
      finally { clearTimeout(timeout); if (callbackTimeout) clearTimeout(callbackTimeout); listener.server.close(); }
      if (callback.searchParams.get('error')) throw new Error('OpenAI authorization was declined or failed. Grant ChatGPT plan usage and retry.');
      const code = callback.searchParams.get('code'); if (!code) throw new Error('OpenAI callback did not contain an authorization code.');
      const returnedClientId = callback.searchParams.get('client_id');
      const clientId = saved?.clientId ?? returnedClientId;
      if (!clientId || clientId === 'dynamic_agent_client') throw new Error('OpenAI did not return an issued client ID. Registration was not completed; retry sign-in.');
      if (saved?.clientId && returnedClientId && returnedClientId !== saved.clientId) throw new Error('OpenAI returned a different client registration than the selected account. Retry sign-in.');
      const response = await postToken({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: listener.redirectUri, resource }, 'authorization code exchange');
      checkTokenResponse(response);
      const scopes = scopesFrom(response, callback.searchParams.get('scope')?.replaceAll('+', ' ').split(/\s+/));
      if (!scopes.includes(requiredScope)) throw new Error('ChatGPT plan-use permission was not granted. Sign in again and approve ChatGPT plan usage.');
      const identity = await verifyIdentityToken(response.id_token!, clientId, nonce, saved?.subject);
      credential = { clientId, extAgentHostId, ...identity, idToken: response.id_token!, accessToken: response.access_token!, refreshToken: response.refresh_token!, expiresAt: Date.now() + response.expires_in! * 1000, scopes };
      await this.store.set({ provider: this.id, credentials: credential, config: { modelAccessVerified: false } });
      await this.verifyModelAccess(credential);
      await this.store.set({ provider: this.id, credentials: credential, config: { modelAccessVerified: true } });
      console.log('✓ ChatGPT subscription connected and model access verified.');
    } catch (error) { clearTimeout(timeout); listener.server.close(); throw error; }
  }
  async logout(): Promise<void> {
    const record = await this.store.get(this.id);
    if (record?.config?.remoteDeployment) console.log('Removing local credentials only. The deployed broker remains authorized; revoke plan access in OpenAI to stop remote use.');
    await this.store.remove(this.id);
  }
}
