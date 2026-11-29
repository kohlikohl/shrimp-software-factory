import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudflareProvider } from '../dist/auth/providers.js';

// Use a fake npx so these tests never install packages or contact Cloudflare.
async function fixture(run) {
  const dir = await mkdtemp(join(tmpdir(), 'shrimp-cloudflare-'));
  const originalPath = process.env.PATH;
  const executable = join(dir, 'npx');
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = __dirname;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls'), JSON.stringify(args) + '\\n');
if (args[0] !== '--yes' || args[1] !== 'wrangler@4.169.0') process.exit(9);
if (args[2] === 'login') {
  if (fs.existsSync(path.join(dir, 'fail'))) process.exit(1);
  fs.writeFileSync(path.join(dir, 'authenticated'), '');
} else {
  if (!fs.existsSync(path.join(dir, 'authenticated'))) process.exit(1);
  console.log(JSON.stringify({ accounts: [{ id: 'account-123', name: 'Test' }] }));
}
`);
  await chmod(executable, 0o755);
  process.env.PATH = `${dir}:${originalPath ?? ''}`;
  const records = {};
  const store = {
    get: async id => records[id],
    set: async record => { records[record.provider] = record; },
    remove: async id => { delete records[id]; },
  };
  try { await run({ dir, records, provider: new CloudflareProvider(store) }); }
  finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  }
}

test('Cloudflare first-run login installs Wrangler without an npm prompt and saves the account', async () => {
  await fixture(async ({ dir, records, provider }) => {
    await provider.authenticate();
    assert.deepEqual(records.cloudflare, { provider: 'cloudflare', config: { accountId: 'account-123' } });
    assert.equal(await provider.validate(), true);
    const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls, [
      ['--yes', 'wrangler@4.169.0', 'whoami', '--json'],
      ['--yes', 'wrangler@4.169.0', 'login'],
      ['--yes', 'wrangler@4.169.0', 'whoami', '--json'],
      ['--yes', 'wrangler@4.169.0', 'whoami', '--json'],
    ]);
  });
});

test('Cloudflare login failure does not save an account', async () => {
  await fixture(async ({ dir, records, provider }) => {
    await writeFile(join(dir, 'fail'), '');
    await assert.rejects(provider.authenticate(), /Wrangler login failed/);
    assert.equal(records.cloudflare, undefined);
  });
});

test('Cloudflare reuses an existing Wrangler login before Shrimp has an account selection', async () => {
  await fixture(async ({ dir, records, provider }) => {
    await writeFile(join(dir, 'authenticated'), '');
    await provider.authenticate();
    assert.equal(records.cloudflare.config.accountId, 'account-123');
    assert.doesNotMatch(await readFile(join(dir, 'calls'), 'utf8'), /login/);
  });
});

test('Cloudflare reuses a validated saved account without login', async () => {
  await fixture(async ({ dir, records, provider }) => {
    await writeFile(join(dir, 'authenticated'), '');
    records.cloudflare = { provider: 'cloudflare', config: { accountId: 'account-123' } };
    await provider.authenticate();
    const calls = await readFile(join(dir, 'calls'), 'utf8');
    assert.doesNotMatch(calls, /login/);
  });
});
