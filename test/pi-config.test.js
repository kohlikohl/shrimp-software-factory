import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { DEFAULT_FACTORY_YAML, parseConfig, ConfigError } from '../dist/runtime/config.js';
import { DEFAULT_PI_FILES, parsePiConfig, resolvePiConfig, referencedPiFiles, safePiPath } from '../dist/runtime/pi-config.js';

const yamlWith = value => DEFAULT_FACTORY_YAML + '\npi: ' + JSON.stringify(value) + '\n';

test('legacy factory configuration remains unchanged; pi is optional and strict', () => {
  assert.equal(parseConfig(DEFAULT_FACTORY_YAML).pi, undefined);
  assert.deepEqual(parseConfig(yamlWith({ settings: { defaultProvider: 'openai', defaultModel: 'gpt-5', defaultThinkingLevel: 'high' } })).pi.settings,
    { defaultProvider: 'openai', defaultModel: 'gpt-5', defaultThinkingLevel: 'high' });
  for (const value of [null, [], { unknown: true }, { settings: { provider: 'openai' } }, { settings: { defaultThinkingLevel: 'super' } }, { settings: { defaultModel: 'bad\nmodel' } }]) {
    assert.throws(() => parseConfig(yamlWith(value)), ConfigError);
  }
});

test('embedded defaults exactly match native published Pi assets', async () => {
  for (const [path, contents] of Object.entries(DEFAULT_PI_FILES)) {
    assert.equal(await readFile(new URL('../pi/' + path, import.meta.url), 'utf8'), contents, path);
  }
  assert.equal((await readdir(new URL('../pi/agents/', import.meta.url))).length, 5);
  const { settings, files } = resolvePiConfig();
  assert.equal(settings.packages[0].source, 'npm:@tintinweb/pi-subagents@0.22.1');
  assert.deepEqual(settings.packages[0].extensions, ['src/index.ts']);
  assert.equal(settings.packages[1].source, 'npm:context-mode');
  assert.deepEqual(settings.packages[1].extensions, ['pi/index.js']);
  assert.equal(settings.defaultProjectTrust, 'never');
  assert.deepEqual(JSON.parse(files['settings.json']), settings);
  assert.equal(JSON.parse(files['subagents.json']).disableDefaultAgents, true);
  assert.match(files['agents/backend-engineer.md'], /prompt_mode: append/);
  assert.equal(settings.defaultProvider, 'openai');
  assert.equal(settings.defaultModel, 'gpt-6.1-sol');
  assert.match(files['SYSTEM.md'], /Never commit, push/);
});

test('resolver overlays native settings, SYSTEM, agents and JSON extension configuration', () => {
  const config = parsePiConfig({
    settings: { defaultProvider: 'openai', defaultModel: 'gpt-5', defaultThinkingLevel: 'high' },
    systemPrompt: { file: 'trusted/SYSTEM.md' },
    packages: [{ source: 'npm:custom@1.0.0', extensions: ['src/*.ts', '!src/old.ts'], skills: [] }],
    extensions: ['trusted/tool.ts'],
    extensionConfigFiles: { 'subagents.json': { inline: '{"maxConcurrent":2}' }, 'custom.json': { file: 'trusted/custom.json' } },
    agents: { 'worker.md': { inline: '---\nname: worker\n---\nCustom instructions.' }, 'custom.md': { file: 'trusted/custom.md' } },
  });
  assert.deepEqual(referencedPiFiles(config), ['trusted/tool.ts', 'trusted/SYSTEM.md', 'trusted/custom.json', 'trusted/custom.md']);
  const blobs = {
    'trusted/tool.ts': 'export default function() {}', 'trusted/SYSTEM.md': 'Trusted system',
    'trusted/custom.json': '{"enabled":true}', 'trusted/custom.md': '---\nname: custom\n---\nCustom',
  };
  const result = resolvePiConfig(config, blobs);
  assert.equal(result.settings.defaultProvider, 'openai');
  assert.deepEqual(result.settings.packages, config.packages);
  assert.deepEqual(result.settings.extensions, ['./resources/trusted/tool.ts']);
  assert.equal(result.files['resources/trusted/tool.ts'], blobs['trusted/tool.ts']);
  assert.equal(result.files['SYSTEM.md'], 'Trusted system');
  assert.equal(result.files['subagents.json'], '{"maxConcurrent":2}');
  assert.equal(result.files['custom.json'], blobs['trusted/custom.json']);
  assert.match(result.files['agents/worker.md'], /Custom instructions/);
  assert.ok(result.files['agents/architect.md']);
});

test('false and empty lists replace package/extension defaults; agents can be disabled', () => {
  for (const disabled of [false, []]) {
    const { settings, files } = resolvePiConfig({ packages: disabled, extensions: disabled, agents: false });
    assert.deepEqual(settings.packages, []);
    assert.deepEqual(settings.extensions, []);
    assert.ok(!Object.keys(files).some(path => path.startsWith('agents/')));
    assert.ok(files['SYSTEM.md']);
  }
});

test('safe paths reject traversal, absolute, drive, control, glob and ambiguous forms', () => {
  for (const path of ['', '/tmp/a', '../a', 'a/../b', 'a/./b', './a', 'a//b', 'a/', 'C:/a', '~/.pi/a', 'a\\b', 'a\0b', 'a\nb', '.git/config', 'a/.git/hooks', 'a/*.ts', 'a/%2e%2e/b']) {
    assert.throws(() => safePiPath(path), ConfigError, path);
    assert.throws(() => parsePiConfig({ systemPrompt: { file: path } }), ConfigError, path);
  }
  assert.equal(safePiPath('.pi/agents/my-agent.md'), '.pi/agents/my-agent.md');
});

test('resource declarations reject unsafe sources, filters and filenames', () => {
  for (const value of [
    { packages: ['git:github.com/a/b'] }, { packages: ['npm:a;touch bad'] }, { packages: ['./local'] },
    { packages: [{ source: 'npm:a', extensions: ['../escape.ts'] }] },
    { extensions: ['tool.json'] }, { extensions: ['../tool.ts'] },
    { agents: { '../bad.md': { inline: 'bad' } } }, { agents: { 'bad.json': { inline: 'bad' } } },
    { extensionConfigFiles: { 'settings.json': { inline: '{}' } } },
    { extensionConfigFiles: { 'AUTH.json': { inline: '{}' } } },
    { extensionConfigFiles: { 'dir/custom.json': { inline: '{}' } } },
    { systemPrompt: { inline: 'x', file: 'a.md' } }, { systemPrompt: {} },
  ]) assert.throws(() => parsePiConfig(value), ConfigError);
});

test('resolver fails closed for missing base blobs or invalid JSON, never reads cwd', () => {
  assert.throws(() => resolvePiConfig({ systemPrompt: { file: 'package.json' } }), /Missing trusted Pi file/);
  assert.throws(() => resolvePiConfig({ extensionConfigFiles: { 'custom.json': { inline: '{bad}' } } }), /Invalid JSON/);
  assert.throws(() => resolvePiConfig({ systemPrompt: { file: 'toString' } }), /Missing trusted Pi file/);
  assert.throws(() => resolvePiConfig({ systemPrompt: { file: 'huge.md' } }, { 'huge.md': 'x'.repeat(262145) }), ConfigError);
});

test('defaults and caller input are not mutated between runs', () => {
  const first = resolvePiConfig();
  first.settings.packages.length = 0;
  first.files['SYSTEM.md'] = 'mutated';
  assert.equal(resolvePiConfig().settings.packages.length, 2);
  assert.notEqual(resolvePiConfig().files['SYSTEM.md'], 'mutated');
  const config = { packages: ['npm:custom'] };
  resolvePiConfig(config).settings.packages.push('npm:other');
  assert.deepEqual(config.packages, ['npm:custom']);
});

test('published schema describes optional Pi configuration and rejects unknown keys', async () => {
  const schema = JSON.parse(await readFile(new URL('../schemas/factory.v1.schema.json', import.meta.url), 'utf8'));
  assert.equal(schema.properties.pi.$ref, '#/$defs/pi');
  assert.equal(schema.$defs.pi.additionalProperties, false);
  assert.ok(!schema.required.includes('pi'));
  const regex = new RegExp(schema.$defs.path.pattern);
  for (const path of ['/tmp/a', '../a', 'a/../b', 'a//b', '.git/config']) assert.equal(regex.test(path), false, path);
  assert.equal(regex.test('.pi/tool.ts'), true);
});
