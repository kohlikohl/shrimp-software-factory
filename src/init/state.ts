import { randomBytes } from 'node:crypto';
import type { CredentialStore } from '../storage.js';

export interface Deployment { id: string; accountId: string; appId?: number; databaseId?: string; url?: string; webhookConfirmedUrl?: string }
export async function deploymentState(store: CredentialStore, accountId: string, appId?: number): Promise<Deployment> {
  if (appId !== undefined && (!Number.isSafeInteger(appId) || appId < 1)) throw new Error('Invalid GitHub App ID.');
  const key = `deployment:${accountId}`;
  const operation = async () => {
    const existing = await store.get(key);
    if (existing) {
      const state = existing.config as unknown as Deployment;
      if (state.accountId !== accountId || !/^shrimp-[a-f0-9]{24}$/.test(state.id)) throw new Error('Invalid saved deployment metadata; refusing to provision resources.');
      if (appId !== undefined && state.appId !== undefined && state.appId !== appId) throw new Error('This Cloudflare deployment belongs to a different GitHub App. Restore the original App credentials or use a separate SHRIMP_CONFIG_DIR profile; refusing to replace secrets for registered repositories.');
      if (appId !== undefined && state.appId === undefined) {
        state.appId = appId;
        await store.set({ ...existing, config: { ...state } });
      }
      return state;
    }
    const state = { id: `shrimp-${randomBytes(12).toString('hex')}`, accountId, appId };
    await store.set({ provider: key, config: { ...state } });
    return state;
  };
  return store.withLock ? store.withLock(key, operation) : operation();
}
export async function saveDeployment(store: CredentialStore, state: Deployment, patch: Partial<Pick<Deployment, 'databaseId' | 'url' | 'webhookConfirmedUrl'>>) {
  const key = `deployment:${state.accountId}`;
  const operation = async () => {
    const current = await store.get(key);
    if (current?.config?.id !== state.id) throw new Error('Deployment metadata changed. Retry onboarding.');
    await store.set({ ...current, config: { ...current.config, ...patch } });
    Object.assign(state, patch);
  };
  if (store.withLock) await store.withLock(key, operation); else await operation();
}
