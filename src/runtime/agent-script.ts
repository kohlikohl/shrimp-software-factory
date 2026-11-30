/** Runs inside the sandbox image, never inside the Worker. Keep stdout JSONL. */
export const AGENT_SCRIPT = String.raw`
import { readFile, writeFile } from 'node:fs/promises';
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';

const input = JSON.parse(await readFile('/opt/shrimp/input.json', 'utf8'));
const agentDir = '/opt/shrimp/agent';
const settings = JSON.parse(await readFile(agentDir + '/settings.json', 'utf8'));
// ModelRuntime and child Pi processes use only the access-only OAuth credential.
// Refresh tokens and GitHub credentials are never available during agent execution.
const modelRuntime = await ModelRuntime.create({ authPath: agentDir + '/auth.json', modelsPath: null });
const model = modelRuntime.getModel(settings.defaultProvider, settings.defaultModel);
if (!model) throw new Error('Configured model is unavailable');
const settingsManager = SettingsManager.inMemory(settings);
settingsManager.setProjectTrusted(false);
// Resource discovery is rooted OUTSIDE the clone. Only the frozen trusted overlay
// and npm packages chosen by it may supply executable extensions.
const resourceLoader = new DefaultResourceLoader({
  cwd: '/opt/shrimp/trusted', agentDir, settingsManager,
  systemPrompt: await readFile(agentDir + '/SYSTEM.md', 'utf8'),
  noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
});
await resourceLoader.reload();
if (resourceLoader.getExtensions().errors.length) throw new Error('Configured extension failed to load');
const { session } = await createAgentSession({
  cwd: '/workspace/repo', agentDir, modelRuntime, model,
  thinkingLevel: settings.defaultThinkingLevel, settingsManager, resourceLoader,
  sessionManager: SessionManager.inMemory('/workspace/repo'),
});
let lastAssistant;
let turns = 0;
let limitExceeded = false;
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
const toolCategories = new Map();
function categoryFor(name, args) {
  if (name === 'Agent') return args?.subagent_type === 'reviewer' ? 'review' : 'delegation';
  if (name === 'get_subagent_result') return 'delegation';
  const source = name === 'bash' ? args?.command
    : name === 'ctx_execute' ? args?.code
    : name === 'ctx_batch' && Array.isArray(args?.commands) ? args.commands.filter(value => typeof value === 'string').join('\n') : undefined;
  if (typeof source !== 'string') return undefined;
  // Derive a fixed label only; never send command text or arguments to the host.
  const command = source.slice(0, 16000);
  if (/\b(npm\s+(ci|install)|pnpm\s+(install|i)|yarn\s+install|pip\s+install|bun\s+install)\b/.test(command)) return 'dependencies';
  if (/\b(npm\s+(test|run\s+(test|lint|typecheck|build))|pnpm\s+(test|lint|typecheck|build)|pytest|vitest|jest|cargo\s+test|go\s+test|node\s+--test)\b/.test(command)) return 'validation';
  return undefined;
}
const unsubscribe = session.subscribe(event => {
  // Metadata only: neither tool arguments/output nor raw provider errors may
  // enter Worker logs (they can contain credentials or arbitrary issue content).
  if (event.type === 'tool_execution_start') {
    const category = categoryFor(event.toolName, event.args);
    toolCategories.set(event.toolCallId, category);
    emit({ type: event.type, tool: event.toolName, category });
  }
  if (event.type === 'tool_execution_end') {
    emit({ type: event.type, tool: event.toolName, category: toolCategories.get(event.toolCallId), error: event.isError });
    toolCategories.delete(event.toolCallId);
  }
  if (event.type === 'auto_retry_start') emit({ type: 'retry_start' });
  if (event.type === 'auto_retry_end') emit({ type: 'retry_end', error: event.success === false });
  if (event.type === 'message_end' && event.message.role === 'assistant') {
    lastAssistant = event.message;
    emit({ type: 'assistant_turn', turn: ++turns, stopReason: event.message.stopReason });
    if (turns >= 100) { limitExceeded = true; void session.abort(); }
  }
  if (event.type === 'agent_settled') emit({ type: event.type });
});
try {
  await session.bindExtensions({});
  await session.prompt(input.prompt);
  if (limitExceeded || !lastAssistant || ['error', 'aborted', 'length'].includes(lastAssistant.stopReason)) {
    throw new Error('Agent did not complete successfully');
  }
  const summary = session.getLastAssistantText();
  if (!summary || !summary.trim()) throw new Error('Agent returned no implementation report');
  await writeFile('/opt/shrimp/result.json', JSON.stringify({ summary: summary.slice(0, 18000) }), { mode: 0o600 });
  emit({ type: 'execution_complete' });
} finally {
  unsubscribe();
  session.dispose();
}
`;
