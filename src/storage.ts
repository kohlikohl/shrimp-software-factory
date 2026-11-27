import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export interface AuthRecord { provider: string; credentials?: Record<string, unknown>; config?: Record<string, unknown> }
export interface CredentialStore { get(provider: string): Promise<AuthRecord | undefined>; set(record: AuthRecord): Promise<void>; remove(provider: string): Promise<void> }
export class FileCredentialStore implements CredentialStore {
  readonly dir = process.env.SHRIMP_CONFIG_DIR ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'shrimp');
  private file = join(this.dir, 'auth.json');
  private async records(): Promise<Record<string, AuthRecord>> { try { return JSON.parse(await readFile(this.file, 'utf8')) as Record<string, AuthRecord>; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw new Error('Unable to read Shrimp authentication store'); } }
  async get(provider: string) { return (await this.records())[provider]; }
  async set(record: AuthRecord) { await mkdir(this.dir, { recursive: true, mode: 0o700 }); const records = await this.records(); records[record.provider] = record; const tmp = `${this.file}.${process.pid}.tmp`; await writeFile(tmp, JSON.stringify(records, null, 2), { mode: 0o600 }); await chmod(tmp, 0o600); await rename(tmp, this.file); }
  async remove(provider: string) { const records = await this.records(); delete records[provider]; await mkdir(this.dir, { recursive: true, mode: 0o700 }); const tmp = `${this.file}.${process.pid}.tmp`; await writeFile(tmp, JSON.stringify(records, null, 2), { mode: 0o600 }); await chmod(tmp, 0o600); await rename(tmp, this.file); }
}
