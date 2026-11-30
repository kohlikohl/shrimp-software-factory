import { DurableObject } from 'cloudflare:workers';
import type { Env } from './types.js';

/** Only the trusted Worker sees the seed. Never pass it to a sandbox. */
export interface OpenAISeed {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
  subject: string;
}
export interface OpenAIAccessCredential {
  accessToken: string;
  expiresAt: number;
  provider: 'openai';
  api: 'openai-responses';
  baseUrl: 'https://api.openai.com/v1';
}
const scope = 'chatgpt.tokens.use.direct';
function validSeed(value: OpenAISeed): boolean {
  return Boolean(value?.clientId && value.accessToken && value.refreshToken && value.subject
    && Number.isFinite(value.expiresAt) && value.scopes?.includes(scope));
}

/** Private singleton, not exposed by the HTTP Worker. Durable marker prevents replay
 * after a crash/network ambiguity between provider rotation and local persistence. */
export class OpenAICredentials extends DurableObject<Env> {
  private serial: Promise<unknown> = Promise.resolve();
  getAccess(minimumValidityMs = 60_000): Promise<OpenAIAccessCredential> {
    const result = this.serial.then(() => this.issue(minimumValidityMs));
    this.serial = result.catch(() => {});
    return result;
  }
  private async issue(minimumValidityMs: number): Promise<OpenAIAccessCredential> {
    if (!Number.isFinite(minimumValidityMs) || minimumValidityMs < 0 || minimumValidityMs > 24 * 3600_000) throw new Error('Invalid credential lifetime requested.');
    if (await this.ctx.storage.get('refreshPending')) throw new Error('OpenAI refresh requires operator recovery; refusing to replay a possibly rotated token.');
    let credential = await this.ctx.storage.get<OpenAISeed>('credential');
    if (!credential) {
      try { credential = JSON.parse(this.env.OPENAI_OAUTH_SEED ?? '') as OpenAISeed; } catch { throw new Error('OpenAI OAuth is not provisioned. Run shrimp init.'); }
      if (!validSeed(credential)) throw new Error('OpenAI OAuth seed is invalid.');
      await this.ctx.storage.put('credential', credential);
    }
    if (credential.expiresAt <= Date.now() + Math.max(60_000, minimumValidityMs)) {
      // Persist before external I/O. Never retry an ambiguous rotating-token exchange.
      await this.ctx.storage.put('refreshPending', true);
      let response: Response;
      try {
        response = await fetch('https://auth.openai.com/api/accounts/oauth/token', {
          method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', client_id: credential.clientId, refresh_token: credential.refreshToken, resource: 'https://api.openai.com/v1' }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch { throw new Error('OpenAI refresh outcome is unknown; operator recovery is required.'); }
      if (!response.ok) throw new Error(`OpenAI refresh failed (HTTP ${response.status}); operator recovery is required.`);
      let token: { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
      try { token = await response.json(); } catch { throw new Error('OpenAI refresh returned invalid data; operator recovery is required.'); }
      const scopes = typeof token.scope === 'string' ? token.scope.split(/\s+/) : credential.scopes;
      if (!token.access_token || !token.refresh_token || !Number.isFinite(token.expires_in) || token.expires_in! <= 0 || !scopes.includes(scope)) throw new Error('OpenAI refresh returned incomplete authorization; operator recovery is required.');
      credential = { ...credential, accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: Date.now() + token.expires_in! * 1000, scopes };
      await this.ctx.storage.transaction(async storage => {
        await storage.put('credential', credential!);
        await storage.delete('refreshPending');
      });
    }
    if (credential.expiresAt <= Date.now() + minimumValidityMs) throw new Error('OpenAI access lifetime is shorter than the requested execution window.');
    return { accessToken: credential.accessToken, expiresAt: credential.expiresAt, provider: 'openai', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' };
  }
}

/** Call from trusted workflow code only. Access tokens are bounded by provider expiry;
 * refresh tokens and OAuth seed must never enter an agent process or tool output. */
export function getOpenAICredential(env: Env, minimumValidityMs = 60_000): Promise<OpenAIAccessCredential> {
  return env.OPENAI_CREDENTIALS.get(env.OPENAI_CREDENTIALS.idFromName('openai')).getAccess(minimumValidityMs);
}
