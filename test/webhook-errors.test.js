import test from 'node:test';
import assert from 'node:assert/strict';
import { configureWebhook } from '../dist/init/github.js';

test('webhook configuration failures expose only a safe HTTP status and retain the cause', async () => {
  for (const status of [403, undefined]) {
    const failure = Object.assign(new Error('sensitive response containing secret-value'), { status });
    const app = { octokit: { request: async route => {
      if (route === 'GET /app/hook/config') return { data: {} };
      throw failure;
    } } };
    await assert.rejects(configureWebhook(app, { slug: 'example', webhookSecret: 'secret-value' }, 'https://example.workers.dev/webhooks/github'), error => {
      assert.equal(error.cause, failure);
      if (status) assert.match(error.message, /GitHub HTTP 403/);
      else assert.doesNotMatch(error.message, /GitHub HTTP/);
      assert.match(error.message, /https:\/\/github.com\/settings\/apps\/example/);
      assert.match(error.message, /Then retry:\n  shrimp init/);
      assert.doesNotMatch(error.message, /secret-value|sensitive response/);
      return true;
    });
  }
});
