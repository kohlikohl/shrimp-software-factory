import { spawn } from 'node:child_process';
import { select } from '@inquirer/prompts';
import type { AuthProvider, AuthStatus, ProviderId } from './types.js';
import type { CredentialStore } from '../storage.js';

export class UnsupportedProvider implements AuthProvider {
  constructor(readonly id: 'openai') {}
  async authenticate(): Promise<never> { throw new Error('ChatGPT subscription sign-in is not yet supported. Shrimp will not fall back to an API key.'); }
  async validate() { return false; }
  async status(): Promise<AuthStatus> { return { provider: this.id, authenticated: false, detail: 'Not configured' }; }
  async logout() {}
}
function run(command: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => { const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] }); let stdout = ''; child.stdout.on('data', d => stdout += d); child.on('error', reject); child.on('close', code => resolve({ code: code ?? 1, stdout })); });
}
// Allow first-run installation without an npm confirmation prompt.
export const wranglerArgs = ['--yes', 'wrangler@4.169.0'];

export class CloudflareProvider implements AuthProvider {
  readonly id = 'cloudflare' as const;
  constructor(private store: CredentialStore) {}
  async validate() {
    const result = await run('npx', [...wranglerArgs, 'whoami', '--json']);
    if (result.code !== 0) return false;
    try { const accounts = JSON.parse(result.stdout).accounts; const saved = await this.store.get(this.id); return Array.isArray(accounts) && accounts.some((a: { id?: string }) => a.id === saved?.config?.accountId); } catch { return false; }
  }
  async status(): Promise<AuthStatus> { const valid = await this.validate(); const record = await this.store.get(this.id); return { provider: this.id, authenticated: valid && Boolean(record?.config?.accountId), detail: valid ? (record?.config?.accountId ? 'Authenticated; account selected' : 'Authenticated; account selection required') : 'Not authenticated' }; }
  async authenticate() {
    // An existing Wrangler session is usable even before Shrimp has selected an account.
    let result = await run('npx', [...wranglerArgs, 'whoami', '--json']);
    if (result.code !== 0) {
      const p = spawn('npx', [...wranglerArgs, 'login'], { stdio: 'inherit' });
      await new Promise<void>((resolve, reject) => { p.on('error', reject); p.on('close', code => code === 0 ? resolve() : reject(new Error('Wrangler login failed. Run `npx wrangler login` and retry.'))); });
      result = await run('npx', [...wranglerArgs, 'whoami', '--json']);
    }
    if (result.code !== 0) throw new Error('Could not verify Wrangler credentials. Run `npx wrangler login` and retry.');
    let accounts: Array<{ id: string; name?: string }>;
    try { accounts = JSON.parse(result.stdout).accounts; } catch { throw new Error('Could not read accounts from Wrangler. Update Wrangler and retry.'); }
    if (!accounts?.length) throw new Error('No Cloudflare accounts are available to this login.');
    const savedId = (await this.store.get(this.id))?.config?.accountId;
    const accountId = accounts.find(a => a.id === savedId)?.id ?? (accounts.length === 1 ? accounts[0].id : await select({ message: 'Select Cloudflare account', choices: accounts.map(a => ({ name: `${a.name ?? 'Account'} (${a.id})`, value: a.id })) }));
    await this.store.set({ provider: this.id, config: { accountId } });
  }
  async logout() { await this.store.remove(this.id); }
}
export function providerId(value: string): ProviderId { if (['github', 'openai', 'cloudflare'].includes(value)) return value as ProviderId; throw new Error(`Unknown provider: ${value}`); }
