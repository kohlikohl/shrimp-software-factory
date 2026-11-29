import test from 'node:test';
import assert from 'node:assert/strict';
import { callbackServer, createGitHubManifest } from '../dist/auth/github.js';

test('GitHub registration submits least-privilege permissions and an enabled Issues webhook', async () => {
  const manifest = createGitHubManifest();
  const callback = await callbackServer('manifest-state', manifest);
  try {
    const response = await fetch(`${callback.url}/start`);
    assert.equal(response.status, 200);
    const html = await response.text();
    const serialized = html.match(/name="manifest" value="([^"]+)"/)[1];
    const submitted = JSON.parse(serialized.replaceAll('&lt;', '<').replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
    assert.deepEqual(submitted.default_permissions, { metadata: 'read', issues: 'write', contents: 'read' });
    assert.deepEqual(submitted.default_events, ['issues']);
    assert.equal(submitted.public, false);
    assert.equal(submitted.hook_attributes.active, true);
    assert.equal(new URL(submitted.hook_attributes.url).hostname, 'localhost.invalid');
    assert.equal(submitted.redirect_url, `${callback.url}/callback`);
    // Callback URLs must not leak into subsequent registrations.
    assert.equal(createGitHubManifest().redirect_url, undefined);
  } finally { callback.server.close(); }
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
