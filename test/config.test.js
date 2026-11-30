import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ConfigError, DEFAULT_FACTORY_YAML, parseConfig } from '../dist/runtime/config.js';
import { defaultFactoryConfig } from '../dist/init/github.js';

const legacyYaml = DEFAULT_FACTORY_YAML.replace(/progress:\n  enabled: true\n  intervalSeconds: 180\n\n/, '');
const withProgress = value => `${legacyYaml}\nprogress: ${JSON.stringify(value)}\n`;

test('progress defaults preserve legacy configuration and match the init template', () => {
  assert.ok(!legacyYaml.includes('progress:'));
  assert.deepEqual(parseConfig(legacyYaml).progress, { enabled: true, intervalSeconds: 180 });
  assert.equal(defaultFactoryConfig, DEFAULT_FACTORY_YAML);
  assert.match(defaultFactoryConfig, /progress:\n  enabled: true\n  intervalSeconds: 180/);
  assert.deepEqual(parseConfig(defaultFactoryConfig).progress, { enabled: true, intervalSeconds: 180 });
});

test('progress supports partial settings, explicit false and inclusive interval bounds', () => {
  for (const [input, expected] of [
    [{}, { enabled: true, intervalSeconds: 180 }],
    [{ enabled: false }, { enabled: false, intervalSeconds: 180 }],
    [{ intervalSeconds: 30 }, { enabled: true, intervalSeconds: 30 }],
    [{ enabled: false, intervalSeconds: 3600 }, { enabled: false, intervalSeconds: 3600 }],
  ]) assert.deepEqual(parseConfig(withProgress(input)).progress, expected);
});

test('progress rejects malformed mappings, unknown keys, non-booleans and invalid intervals', () => {
  for (const input of [null, [], false, 180, 'enabled', { unknown: true },
    ...[null, 0, 1, 'false', [], {}].map(enabled => ({ enabled })),
    ...[null, false, '180', 0, -1, 29, 3601, 180.5, [], {}].map(intervalSeconds => ({ intervalSeconds })),
    { enabled: false, intervalSeconds: 0 },
  ]) assert.throws(() => parseConfig(withProgress(input)), ConfigError, JSON.stringify(input));
  assert.throws(() => parseConfig(`${legacyYaml}\nprogress:\n  enabled: true\n  enabled: false\n`), ConfigError);
});

test('progress schema matches parser defaults, optional fields and bounds', async () => {
  const schema = JSON.parse(await readFile(new URL('../schemas/factory.v1.schema.json', import.meta.url), 'utf8'));
  const progress = schema.properties.progress;
  assert.ok(!schema.required.includes('progress'));
  assert.equal(progress.type, 'object');
  assert.equal(progress.additionalProperties, false);
  assert.equal(progress.required, undefined);
  assert.deepEqual(progress.default, parseConfig(legacyYaml).progress);
  assert.deepEqual(progress.properties.enabled, { type: 'boolean', default: true });
  assert.deepEqual(progress.properties.intervalSeconds, { type: 'integer', minimum: 30, maximum: 3600, default: 180 });
});
