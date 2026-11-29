import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const message = 'GitHub App setup is incomplete for owner/repo.\n\nMissing requirements:\n  • Issues event subscription\n\nTo fix:\n  1. Open settings:\n     https://github.com/settings/apps/example/permissions\n\nThen retry:\n  shrimp init';
function environment(overrides) {
  const env = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  return { ...env, ...overrides };
}
function render(env) {
  const script = `import { formatError, heading, success } from './dist/output.js'; console.log(heading('Step 1/3 — GitHub')); console.log(success('✓ Authentication validated')); console.error(formatError(${JSON.stringify(message)}));`;
  const result = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: environment(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return result.toString();
}
// Capture both streams without relying on the test runner's terminal capabilities.
function renderError(env) {
  return execFileSync(process.execPath, ['--input-type=module', '-e', `import { formatError } from './dist/output.js'; process.stdout.write(formatError(${JSON.stringify(message)}));`], {
    env: environment(env),
  }).toString();
}

test('error layout separates the failure, missing requirements, fixes, and retry', () => {
  const text = renderError({ NO_COLOR: '1' });
  assert.ok(text.startsWith('✖ Unable to continue\n  GitHub App setup is incomplete for owner/repo.\n\n'));
  assert.match(text, /What needs attention\n  • Issues event subscription/);
  assert.match(text, /How to fix\n  1\. Open settings:/);
  assert.match(text, /Resume setup\n  shrimp init$/);
  assert.doesNotMatch(text, /\x1b\[/);
});

test('terminal colors distinguish errors, requirements, links, and commands', () => {
  const text = renderError({ FORCE_COLOR: '1' });
  assert.match(text, /\x1b\[31m/);
  assert.match(text, /\x1b\[33m/);
  assert.match(text, /\x1b\[36m/);
  assert.match(text, /\x1b\[32m/);
  assert.match(text, /\x1b\[4m/);
  assert.match(render({ FORCE_COLOR: '1' }), /\x1b\[32m✓ Authentication validated/);
});

test('redirected output is plain by default', () => {
  assert.doesNotMatch(renderError({}), /\x1b\[/);
});
