import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callbackListener, OpenAIProvider } from '../dist/auth/openai.js';
import { FileCredentialStore } from '../dist/storage.js';

const baseCredential = { clientId: 'oaiapp_test-issued', extAgentHostId: 'urn:uuid:test-host', idToken: 'opaque-id-token', accessToken: 'access-secret', refreshToken: 'refresh-secret', expiresAt: Date.now() + 3600_000, scopes: ['openid', 'offline_access', 'chatgpt.tokens.use.direct'], subject: 'account-subject' };

test('OpenAI callback rejects invalid state and accepts matching callback state', async () => {
  const callback = await callbackListener('expected-state');
  try {
    const rejected = assert.rejects(callback.callback, /state validation failed/);
    const response = await fetch(`${callback.redirectUri}?code=must-not-be-used&state=wrong-state`);
    assert.equal(response.status, 400); await rejected;
  } finally { callback.server.close(); }
  const good = await callbackListener('correct-state');
  try {
    const response = await fetch(`${good.redirectUri}?code=temporary-code&state=correct-state&client_id=oaiapp_test-issued`);
    assert.equal(response.status, 200); assert.equal((await good.callback).searchParams.get('code'), 'temporary-code');
  } finally { good.server.close(); }
});

test('OpenAI model access uses the official catalog and non-persisting streamed Responses request', async () => {
  const records = { openai: { provider: 'openai', credentials: baseCredential, config: { modelAccessVerified: false } } };
  const store = { get: async id => records[id], set: async value => { records[value.provider] = value; }, remove: async id => { delete records[id]; } };
  const originalFetch = globalThis.fetch; const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url) === 'https://api.openai.com/v1/models') return new Response(JSON.stringify({ models: [{ slug: 'available-model', visibility: 'list' }] }), { status: 200 });
    if (String(url) === 'https://api.openai.com/v1/responses') return new Response('data: {"type":"response.completed"}\n\n', { status: 200 });
    throw new Error('Unexpected URL');
  };
  const originalLog = console.log; console.log = () => {};
  try {
    const provider = new OpenAIProvider(store);
    assert.equal(await provider.validate(), false);
    await provider.authenticate();
    assert.equal(records.openai.config.modelAccessVerified, true);
    const request = JSON.parse(requests[1].options.body);
    assert.equal(request.model, 'available-model'); assert.deepEqual(request.input, [{ role: 'user', content: 'Say exactly: OK.' }]); assert.equal(request.store, false); assert.equal(request.stream, true);
    assert.equal(requests[1].options.headers.authorization, 'Bearer access-secret');
    assert.equal(await provider.validate(), true);
    const status = await provider.status();
    assert.equal(status.authenticated, true);
    assert.doesNotMatch(JSON.stringify(status), /access-secret|refresh-secret|opaque-id-token/);
  } finally { globalThis.fetch = originalFetch; console.log = originalLog; }
});

test('expired OpenAI access atomically replaces the rotating refresh token', async () => {
  const records = { openai: { provider: 'openai', credentials: { ...baseCredential, expiresAt: 0 }, config: { modelAccessVerified: true } } };
  const store = { get: async id => records[id], set: async value => { records[value.provider] = value; }, remove: async id => { delete records[id]; } };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    assert.match(options.body.toString(), /grant_type=refresh_token/);
    return new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope: 'openid offline_access chatgpt.tokens.use.direct' }), { status: 200 });
  };
  try {
    assert.equal(await new OpenAIProvider(store).validate(), true);
    assert.equal(records.openai.credentials.refreshToken, 'new-refresh');
    assert.equal(records.openai.credentials.accessToken, 'new-access');
  } finally { globalThis.fetch = originalFetch; }
});

test('concurrent OpenAI status checks serialize one-time rotating refresh tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-oauth-lock-'));
  const prior = process.env.SHRIMP_CONFIG_DIR; process.env.SHRIMP_CONFIG_DIR = dir;
  const originalFetch = globalThis.fetch; let refreshes = 0;
  try {
    const store = new FileCredentialStore();
    await store.set({ provider: 'openai', credentials: { ...baseCredential, expiresAt: 0 }, config: { modelAccessVerified: true } });
    globalThis.fetch = async (_url, options) => {
      refreshes++;
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.match(options.body.toString(), /grant_type=refresh_token/);
      return new Response(JSON.stringify({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope: 'openid offline_access chatgpt.tokens.use.direct' }), { status: 200 });
    };
    const provider = new OpenAIProvider(store);
    const results = await Promise.all([provider.validate(), provider.validate()]);
    assert.deepEqual(results, [true, true]); assert.equal(refreshes, 1);
  } finally { globalThis.fetch = originalFetch; if (prior === undefined) delete process.env.SHRIMP_CONFIG_DIR; else process.env.SHRIMP_CONFIG_DIR = prior; await rm(dir, { recursive: true, force: true }); }
});
