/** Fixed diagnostic vocabulary shared by the Worker and CLI. Never expose raw errors. */
export const BROWSER_STAGES = [
  'sandbox', 'fixture_write', 'fixture_start', 'fixture_ready', 'browser_launch',
  'browser_context', 'browser_routing', 'browser_page', 'navigation', 'title_check',
  'asset_check', 'interaction_check', 'screenshot', 'artifact_screenshot', 'artifact_report', 'report',
] as const;
export type BrowserStage = typeof BROWSER_STAGES[number];
export const BROWSER_FAILURE_CODES = ['rpc_serialization_disabled', 'timeout', 'operation_failed'] as const;
export type BrowserFailureCode = typeof BROWSER_FAILURE_CODES[number];
export function browserFailureCode(error: unknown): BrowserFailureCode {
  if (!(error instanceof Error)) return 'operation_failed';
  if (error.message.includes('AbortSignal serialization is not enabled')) return 'rpc_serialization_disabled';
  if (error.name === 'TimeoutError' || error.message === 'deadline' || /timeout .*exceeded/i.test(error.message)) return 'timeout';
  return 'operation_failed';
}
