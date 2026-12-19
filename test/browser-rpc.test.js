import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { wranglerConfig } from '../dist/init/cloudflare.js';

// Exercise the real transport boundary mocked out by browser.test.js. Forwarding
// a deadline-signaled Request over DO RPC needs enable_abortsignal_rpc, even
// though the call and its TypeScript signatures otherwise look valid.
const script = `
import { DurableObject } from 'cloudflare:workers';
export class Fixture extends DurableObject {
  containerFetch(request, port) {
    return Response.json({ path: new URL(request.url).pathname, port, aborted: request.signal.aborted });
  }
  async waitForAbort(signal, ready) {
    await ready();
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return signal.aborted;
  }
}
export default {
  async fetch(request, env) {
    try {
      const box = env.FIXTURE.getByName('fixture');
      if (new URL(request.url).pathname === '/cancel') {
        const controller = new AbortController();
        const aborted = await box.waitForAbort(controller.signal, () => controller.abort());
        return Response.json({ aborted });
      }
      return await box.containerFetch(new Request('http://localhost:8080/', { signal: AbortSignal.timeout(10000) }), 8080);
    } catch (error) {
      return Response.json({ name: error.name, message: error.message }, { status: 500 });
    }
  }
};`;

test('generated production flags support deadline Requests and cancellation across real Workers RPC', { timeout: 30000 }, async () => {
  const config = wranglerConfig({ id: 'shrimp-000000000000000000000000', accountId: '0'.repeat(32) });
  assert.ok(config.compatibility_flags.includes('enable_abortsignal_rpc'));
  const options = {
    modules: true, script, compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    durableObjects: { FIXTURE: { className: 'Fixture', useSQLite: true } },
  };
  const mf = new Miniflare(convertV4MiniflareOptions(options));
  try {
    const response = await mf.dispatchFetch('https://test/forward');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { path: '/', port: 8080, aborted: false });
    assert.deepEqual(await (await mf.dispatchFetch('https://test/cancel')).json(), { aborted: true });
    // Prove the old configuration reproduces the exact failure, not a mock.
    await mf.setOptions(convertV4MiniflareOptions({ ...options, compatibilityFlags: ['nodejs_compat'] }));
    const previous = await mf.dispatchFetch('https://test/forward');
    assert.equal(previous.status, 500);
    assert.deepEqual(await previous.json(), { name: 'DataCloneError', message: 'AbortSignal serialization is not enabled.' });
  } finally { await mf.dispose(); }
});
