import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';

export interface AuthRecord { provider: string; credentials?: Record<string, unknown>; config?: Record<string, unknown> }
export interface CredentialStore {
  get(provider: string): Promise<AuthRecord | undefined>;
  set(record: AuthRecord): Promise<void>;
  remove(provider: string): Promise<void>;
  withLock?<T>(provider: string, operation: () => Promise<T>): Promise<T>;
}
const transaction = new AsyncLocalStorage<string>();
const configDirectory = () => process.env.SHRIMP_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'shrimp');
async function atomicJson(file: string, value: unknown) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
}

/** Non-sensitive, stable machine/profile metadata kept separately from auth.json. */
export class FileConfigStore {
  readonly dir = configDirectory();
  private file = join(this.dir, 'settings.json');
  async getOrCreateHostId(): Promise<string> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try { await readFile(this.file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Unable to read Shrimp configuration'); await writeFile(this.file, '{}', { mode: 0o600 }); }
    const release = await lockfile.lock(this.file, { retries: { retries: 20, minTimeout: 50, maxTimeout: 500 } });
    try {
      let settings: Record<string, unknown>;
      try { settings = JSON.parse(await readFile(this.file, 'utf8')) as Record<string, unknown>; } catch { throw new Error('Unable to read Shrimp configuration'); }
      if (typeof settings.openaiHostId === 'string') return settings.openaiHostId;
      const hostId = `urn:uuid:${randomUUID()}`;
      await atomicJson(this.file, { ...settings, openaiHostId: hostId });
      return hostId;
    } finally { await release(); }
  }
}

/** Atomic, owner-only local storage. Provider tokens stay in this Shrimp-owned profile. */
export class FileCredentialStore implements CredentialStore {
  readonly dir = configDirectory();
  private file = join(this.dir, 'auth.json');
  private inTransaction() { return transaction.getStore() === this.file; }
  private async records(): Promise<Record<string, AuthRecord>> {
    try { return JSON.parse(await readFile(this.file, 'utf8')) as Record<string, AuthRecord>; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw new Error('Unable to read Shrimp authentication store'); }
  }
  async get(provider: string) { return (await this.records())[provider]; }
  async set(record: AuthRecord) {
    const write = async () => { await mkdir(this.dir, { recursive: true, mode: 0o700 }); const records = await this.records(); records[record.provider] = record; await atomicJson(this.file, records); };
    if (this.inTransaction()) return write();
    return this.withLock!(record.provider, write);
  }
  async remove(provider: string) {
    const write = async () => { const records = await this.records(); delete records[provider]; await mkdir(this.dir, { recursive: true, mode: 0o700 }); await atomicJson(this.file, records); };
    if (this.inTransaction()) return write();
    return this.withLock!(provider, write);
  }
  async withLock<T>(_provider: string, operation: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try { await readFile(this.file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; await writeFile(this.file, '{}', { mode: 0o600 }); }
    const release = await lockfile.lock(this.file, { retries: { retries: 20, minTimeout: 50, maxTimeout: 500 } });
    try { return await transaction.run(this.file, operation); }
    finally { await release(); }
  }
}
