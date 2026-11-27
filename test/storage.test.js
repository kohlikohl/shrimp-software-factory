import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCredentialStore } from '../dist/storage.js';

test('credential store persists atomically with restrictive permissions and removes provider entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-test-'));
  try {
    process.env.SHRIMP_CONFIG_DIR = dir;
    const store = new FileCredentialStore();
    await store.set({ provider: 'github', credentials: { secret: 'never-print-me' } });
    assert.equal((await store.get('github')).credentials.secret, 'never-print-me');
    assert.equal((await stat(join(dir, 'auth.json'))).mode & 0o777, 0o600);
    assert.match(await readFile(join(dir, 'auth.json'), 'utf8'), /never-print-me/);
    await store.remove('github');
    assert.equal(await store.get('github'), undefined);
  } finally { delete process.env.SHRIMP_CONFIG_DIR; await rm(dir, { recursive: true, force: true }); }
});
