import { parseDocument } from 'yaml';
import { parsePiConfig, type PiConfig } from './pi-config.js';
export type { PiConfig } from './pi-config.js';

export const DEFAULT_FACTORY_YAML = `version: 1

triggers:
  issues:
    enabled: true
    label: shrimp:ready

execution:
  maxConcurrentRuns: 1
  maxRetries: 3

progress:
  enabled: true
  intervalSeconds: 180

workflow:
  preset: issue-to-pr

approval:
  merge: manual
`;
export const LABELS = {
  running: 'shrimp:in-progress', review: 'shrimp:review', blocked: 'shrimp:blocked',
  failed: 'shrimp:failed', done: 'shrimp:done',
} as const;
export interface FactoryConfig {
  version: 1;
  triggers: { issues: { enabled: boolean; label: string } };
  execution: { maxConcurrentRuns: number; maxRetries: number };
  progress: { enabled: boolean; intervalSeconds: number };
  workflow: { preset: 'issue-to-pr' };
  approval: { merge: 'manual' };
  pi?: PiConfig;
}
export class ConfigError extends Error {}
function object(value: unknown, keys: string[], context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(`${context} must be a mapping`);
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some(key => !keys.includes(key))) throw new ConfigError(`Unknown ${context} key`);
  return result;
}
function integer(value: unknown, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
  return value as number;
}
export function parseConfig(source: string): FactoryConfig {
  if (new TextEncoder().encode(source).byteLength > 64 * 1024) throw new ConfigError('factory.yaml exceeds 64 KiB');
  let value: unknown;
  try {
    const document = parseDocument(source, { uniqueKeys: true, version: '1.2' });
    if (document.errors.length || document.warnings.length) throw new Error('Invalid YAML');
    value = document.toJS({ maxAliasCount: 20 });
  } catch { throw new ConfigError('Invalid factory.yaml'); }
  const root = object(value, ['version', 'triggers', 'execution', 'progress', 'workflow', 'approval', 'pi'], 'config');
  if (root.version !== 1) throw new ConfigError('Unsupported factory.yaml version');
  const triggers = object(root.triggers, ['issues'], 'triggers');
  const issues = object(triggers.issues, ['enabled', 'label'], 'triggers.issues');
  if (typeof issues.enabled !== 'boolean') throw new ConfigError('triggers.issues.enabled must be boolean');
  if (typeof issues.label !== 'string' || !issues.label.trim() || issues.label.length > 50 || /[\r\n\x00]/.test(issues.label)) throw new ConfigError('Invalid trigger label');
  if (Object.values(LABELS).includes(issues.label.toLowerCase() as typeof LABELS[keyof typeof LABELS])) throw new ConfigError('Trigger label must not be a lifecycle label');
  const execution = object(root.execution, ['maxConcurrentRuns', 'maxRetries'], 'execution');
  const progress = 'progress' in root ? object(root.progress, ['enabled', 'intervalSeconds'], 'progress') : {};
  const progressEnabled = 'enabled' in progress ? progress.enabled : true;
  if (typeof progressEnabled !== 'boolean') throw new ConfigError('progress.enabled must be boolean');
  const workflow = object(root.workflow, ['preset'], 'workflow');
  const approval = object(root.approval, ['merge'], 'approval');
  if (workflow.preset !== 'issue-to-pr') throw new ConfigError('Unsupported workflow preset');
  if (approval.merge !== 'manual') throw new ConfigError('Only manual merge approval is supported');
  return {
    version: 1,
    triggers: { issues: { enabled: issues.enabled, label: issues.label } },
    execution: {
      maxConcurrentRuns: integer(execution.maxConcurrentRuns, 1, 10, 'maxConcurrentRuns'),
      maxRetries: integer(execution.maxRetries, 0, 10, 'maxRetries'),
    },
    progress: {
      enabled: progressEnabled,
      intervalSeconds: 'intervalSeconds' in progress ? integer(progress.intervalSeconds, 30, 3600, 'progress.intervalSeconds') : 180,
    },
    workflow: { preset: 'issue-to-pr' }, approval: { merge: 'manual' },
    ...('pi' in root ? { pi: parsePiConfig(root.pi) } : {}),
  };
}
