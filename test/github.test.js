import test from 'node:test';
import assert from 'node:assert/strict';
import { callbackServer } from '../dist/auth/github.js';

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
