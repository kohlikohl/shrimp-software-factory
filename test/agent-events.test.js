import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_SCRIPT } from '../dist/runtime/agent-script.js';

// Exercise the actual embedded runner with only its SDK/filesystem boundary
// substituted: no inference, credentials, extension loading, or real subprocesses.
test('runner exports safe event categories and retry metadata, never source text or tool results', async () => {
  const output = [];
  const files = new Map();
  let subscriber;
  const session = {
    subscribe(fn) { subscriber = fn; return () => {}; },
    async bindExtensions() {},
    async prompt() {
      const cases = [
        ['bash', { command: 'npm ci --token=SECRET' }, 'dependencies'],
        ['bash', { command: 'npm test; echo SECRET' }, 'validation'],
        ['ctx_execute', { language: 'shell', code: 'npm run typecheck # SECRET' }, 'validation'],
        ['ctx_batch', { commands: ['pip install SECRET'] }, 'dependencies'],
        ['Agent', { subagent_type: 'reviewer', prompt: 'SECRET' }, 'review'],
        ['Agent', { subagent_type: 'worker', prompt: 'SECRET' }, 'delegation'],
        ['get_subagent_result', { agent_id: 'SECRET' }, 'delegation'],
        ['read', { path: 'SECRET' }, undefined],
      ];
      for (let i = 0; i < cases.length; i++) {
        const [toolName, args] = cases[i];
        subscriber({ type: 'tool_execution_start', toolName, args, toolCallId: String(i) });
        subscriber({ type: 'tool_execution_end', toolName, toolCallId: String(i), result: { content: 'SECRET' }, isError: false });
      }
      subscriber({ type: 'auto_retry_start', errorMessage: 'SECRET' });
      subscriber({ type: 'auto_retry_end', success: false, finalError: 'SECRET' });
      subscriber({ type: 'message_update', text: 'SECRET RAW REASONING' });
      subscriber({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: 'SECRET' } });
      subscriber({ type: 'agent_settled' });
    },
    getLastAssistantText() { return 'Implementation report'; },
    dispose() {},
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runner = new AsyncFunction('readFile', 'writeFile', 'createAgentSession', 'DefaultResourceLoader', 'ModelRuntime', 'SessionManager', 'SettingsManager', 'process',
    AGENT_SCRIPT.replace(/import \{ readFile, writeFile \} from 'node:fs\/promises';/, '')
      .replace(/import \{[\s\S]*?\} from '@earendil-works\/pi-coding-agent';/, ''));
  await runner(
    async path => JSON.stringify(path.endsWith('input.json') ? { prompt: 'Issue' } : { defaultProvider: 'openai', defaultModel: 'model' }),
    async (path, content) => { files.set(path, content); },
    async () => ({ session }),
    class { async reload() {} getExtensions() { return { errors: [] }; } },
    { async create() { return { getModel() { return {}; } }; } },
    { inMemory() { return {}; } },
    { inMemory() { return { setProjectTrusted() {} }; } },
    { stdout: { write(line) { output.push(JSON.parse(line)); } } },
  );
  const starts = output.filter(event => event.type === 'tool_execution_start');
  assert.deepEqual(starts.map(event => event.category), ['dependencies', 'validation', 'validation', 'dependencies', 'review', 'delegation', 'delegation', undefined]);
  assert.deepEqual(output.filter(event => event.type === 'tool_execution_end').map(event => event.category), starts.map(event => event.category));
  assert.ok(output.some(event => event.type === 'retry_start'));
  assert.ok(output.some(event => event.type === 'retry_end' && event.error === true));
  assert.doesNotMatch(JSON.stringify(output), /SECRET|REASONING/);
  assert.equal(JSON.parse(files.get('/opt/shrimp/result.json')).summary, 'Implementation report');
});
