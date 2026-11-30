import test from 'node:test';
import assert from 'node:assert/strict';
import { callbackServer, createGitHubManifest, GitHubProvider } from '../dist/auth/github.js';

test('GitHub registration submits least-privilege permissions and an enabled Issues webhook', async () => {
  const manifest = createGitHubManifest('https://shrimp.example/webhooks/github');
  const callback = await callbackServer('manifest-state', manifest);
  try {
    const response = await fetch(`${callback.url}/start`);
    assert.equal(response.status, 200);
    const html = await response.text();
    const serialized = html.match(/name="manifest" value="([^"]+)"/)[1];
    const submitted = JSON.parse(serialized.replaceAll('&lt;', '<').replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
    assert.deepEqual(submitted.default_permissions, { metadata: 'read', issues: 'write', contents: 'write', pull_requests: 'write' });
    assert.deepEqual(submitted.default_events, ['issues']);
    assert.equal(submitted.public, false);
    assert.equal(submitted.hook_attributes.active, true);
    assert.equal(submitted.hook_attributes.url, 'https://shrimp.example/webhooks/github');
    assert.equal(submitted.redirect_url, `${callback.url}/callback`);
    // Callback URLs must not leak into subsequent registrations.
    assert.equal(createGitHubManifest('https://shrimp.example/webhooks/github').redirect_url, undefined);
  } finally { callback.server.close(); }
});

test('new App creation requires a real HTTPS endpoint and standalone login directs to init', async () => {
  for (const url of [undefined, 'http://example.com/hook', 'https://localhost.invalid/hook']) assert.throws(() => createGitHubManifest(url), /HTTPS|shrimp init/);
  const provider = new GitHubProvider({ get: async () => undefined });
  await assert.rejects(provider.authenticate(), /shrimp init/);
});

test('manifest conversion immediately saves provenance and interrupted installation resumes without recreation', async () => {
  let record; let registrations = 0; let interrupted = true;
  const webhookUrl = 'https://shrimp.example/webhooks/github';
  const store = { get: async () => record, set: async value => { record = structuredClone(value); } };
  const client = { request: async () => ({ data: {} }) };
  const options = {
    createApp: () => ({ octokit: { request: async () => ({ data: [{ id: 456, account: { login: 'owner' } }] }) }, getInstallationOctokit: async () => client }),
    open: async url => {
      if (!url.endsWith('/start')) return;
      registrations++;
      const html = await (await fetch(url)).text();
      const state = html.match(/apps\/new\?state=([^\"]+)/)[1];
      await fetch(`${url.replace('/start', '/callback')}?state=${state}&code=code`);
    },
    fetch: async () => new Response(JSON.stringify({ id: 123, pem: 'key', webhook_secret: 'secret', slug: 'shrimp' })),
    input: async () => {
      assert.equal(record.credentials.manifestWebhookUrl, webhookUrl);
      assert.equal(record.credentials.appId, 123);
      if (interrupted) throw new Error('Installation interrupted');
      return '';
    },
  };
  await assert.rejects(new GitHubProvider(store, options).authenticate({ webhookUrl }), /Installation interrupted/);
  assert.equal(record.config, undefined);
  interrupted = false;
  await new GitHubProvider(store, options).authenticate();
  assert.equal(registrations, 1);
  assert.equal(record.credentials.manifestWebhookUrl, webhookUrl);
  assert.equal(record.config.installationId, 456);
});

test('GitHub manifest callback rejects invalid state and never accepts its code', async () => {
  const callback = await callbackServer('expected-state', {});
  try {
    const rejected = assert.rejects(callback.result, /state validation failed/);
    const response = await fetch(`${callback.url}/callback?code=must-not-be-used&state=attacker-state`);
    assert.equal(response.status, 400);
    await rejected;
  } finally { callback.server.close(); }
});

test('GitHub manifest callback resolves a code only with matching state', async () => {
  const manifest = {};
  const callback = await callbackServer('good-state', manifest);
  try {
    assert.equal(manifest.redirect_url, `${callback.url}/callback`);
    const response = await fetch(`${callback.url}/callback?code=temporary-code&state=good-state`);
    assert.equal(response.status, 200);
    assert.equal(await callback.result, 'temporary-code');
  } finally { callback.server.close(); }
});
