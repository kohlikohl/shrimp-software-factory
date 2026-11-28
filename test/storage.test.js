import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileCredentialStore, FileConfigStore } from '../dist/storage.js';

test('credential store persists atomically with restrictive permissions and removes provider entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-test-'));
  try {
    process.env.SHRIMP_CONFIG_DIR = dir;
    const store = new FileCredentialStore();
    await Promise.all([store.set({ provider: 'github', credentials: { secret: 'never-print-me' } }), store.set({ provider: 'openai', credentials: { token: 'another-secret' } })]);
    assert.equal((await store.get('github')).credentials.secret, 'never-print-me');
    assert.equal((await store.get('openai')).credentials.token, 'another-secret');
    assert.equal((await stat(join(dir, 'auth.json'))).mode & 0o777, 0o600);
    assert.match(await readFile(join(dir, 'auth.json'), 'utf8'), /never-print-me/);
    await store.remove('github');
    assert.equal(await store.get('github'), undefined);
    const config = new FileConfigStore();
    const hostId = await config.getOrCreateHostId();
    assert.match(hostId, /^urn:uuid:/);
    assert.equal(await config.getOrCreateHostId(), hostId);
    assert.doesNotMatch(await readFile(join(dir, 'settings.json'), 'utf8'), /never-print-me/);
  } finally { delete process.env.SHRIMP_CONFIG_DIR; await rm(dir, { recursive: true, force: true }); }
});
