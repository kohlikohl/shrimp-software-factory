import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { provisionOpenAI } from '../dist/init/cloudflare.js';
import { OpenAIProvider } from '../dist/auth/openai.js';

const seed = { clientId: 'issued-client', subject: 'subject', accessToken: 'access-before', refreshToken: 'refresh-before', expiresAt: 0, scopes: ['chatgpt.tokens.use.direct'] };
const state = { accountId: 'account', id: 'shrimp-test' };
const memoryStore = () => {
  const records = { openai: { provider: 'openai', credentials: { ...seed, extAgentHostId: 'host', idToken: 'identity-secret' }, config: { modelAccessVerified: true } } };
  return { records, get: async key => structuredClone(records[key]), set: async record => { records[record.provider] = structuredClone(record); }, remove: async key => { delete records[key]; } };
};

test('OAuth transfer pauses local rotation before private upload, retries safely and never reseeds on init', async () => {
  const store = memoryStore();
  await assert.rejects(provisionOpenAI(store, state, async () => { throw new Error('sensitive upstream output'); }), error => {
    assert.match(error.message, /rerun shrimp init/); assert.doesNotMatch(error.message, /sensitive/); return true;
  });
  assert.equal(store.records.openai.config.remoteDeployment, 'account/shrimp-test');
  let uploads = 0;
  await provisionOpenAI(store, state, async value => {
    uploads++;
    assert.deepEqual(JSON.parse(value), seed);
    assert.equal(await new OpenAIProvider(store).validate(), true, 'local validation must not refresh transferred token');
  });
  await provisionOpenAI(store, state, async () => { uploads++; });
  assert.equal(uploads, 1);
  await assert.rejects(provisionOpenAI(store, { ...state, id: 'other' }, async () => {}), /another deployment/);
  await assert.rejects(new OpenAIProvider(store).authenticate({ force: true }), /deployed broker/);
  assert.equal((await new OpenAIProvider(store).status()).authenticated, true);
});

async function brokerFixture(outboundService, operation) {
  const bundle = await build({ stdin: { contents: `
    import { OpenAICredentials, getOpenAICredential } from './src/runtime/credentials.ts';
    export { OpenAICredentials };
    export default { async fetch(request, env) {
      try { return Response.json(await getOpenAICredential(env, Number(new URL(request.url).searchParams.get('minimum') ?? 60000))); }
      catch { return Response.json({ error: 'credential_unavailable' }, { status: 503 }); }
    } };`, resolveDir: process.cwd() }, bundle: true, format: 'esm', platform: 'neutral', external: ['cloudflare:*'], write: false });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-04-01', bindings: { OPENAI_OAUTH_SEED: JSON.stringify(seed) }, durableObjects: { OPENAI_CREDENTIALS: { className: 'OpenAICredentials', useSQLite: true } }, outboundService }));
  try { await operation(mf); } finally { await mf.dispose(); }
}

test('private Durable Object serializes refresh, persists rotation, and returns access-only credentials', async () => {
  let calls = 0;
  await brokerFixture(async request => {
    calls++;
    assert.equal(request.url, 'https://auth.openai.com/api/accounts/oauth/token');
    assert.equal((await request.formData()).get('refresh_token'), calls === 1 ? 'refresh-before' : 'rotated-refresh-secret');
    return Response.json({ access_token: 'short-lived-access', refresh_token: 'rotated-refresh-secret', expires_in: 3600 });
  }, async mf => {
    const responses = await Promise.all(Array.from({ length: 6 }, () => mf.dispatchFetch('https://internal.test/')));
    for (const response of responses) {
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.accessToken, 'short-lived-access'); assert.equal(body.provider, 'openai');
      assert.deepEqual(Object.keys(body).sort(), ['accessToken', 'api', 'baseUrl', 'expiresAt', 'provider']);
      assert.doesNotMatch(JSON.stringify(body), /refresh|subject|client/);
    }
    assert.equal(calls, 1);
    assert.equal((await mf.dispatchFetch('https://internal.test/?minimum=7200000')).status, 503);
    assert.equal(calls, 2, 'refresh attempts to satisfy lifetime but rejects an insufficient grant');
  });
});

test('ambiguous refresh is durably fail-closed rather than replaying a rotating refresh token', async () => {
  let calls = 0;
  await brokerFixture(async () => { calls++; return new Response(null, { status: 502 }); }, async mf => {
    assert.equal((await mf.dispatchFetch('https://internal.test/')).status, 503);
    assert.equal((await mf.dispatchFetch('https://internal.test/')).status, 503);
    assert.equal(calls, 1);
  });
});
