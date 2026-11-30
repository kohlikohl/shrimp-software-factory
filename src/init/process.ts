import { spawn } from 'node:child_process';

export interface CommandResult { stdout: string; stderr: string }
export type Run = (command: string, args: string[], options?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; onOutput?: (stream: 'stdout' | 'stderr', data: string) => void }) => Promise<CommandResult>;
export const run: Run = (command, args, options = {}) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; options.onOutput?.('stdout', chunk); });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; options.onOutput?.('stderr', chunk); });
  child.on('error', reject);
  child.stdin.on('error', () => {});
  child.stdin.end(options.input);
  child.on('close', code => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${command} ${args.slice(0, 4).join(' ')} failed (exit ${code}). ${options.input ? 'Check provider credentials and retry.' : stderr.trim()}`)));
});

export interface Repository { owner: string; repo: string; fullName: string; root?: string }
export function parseGitHubRemote(remote: string): Repository {
  const match = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(remote.trim());
  if (!match || ['.', '..'].includes(match[1]) || ['.', '..'].includes(match[2])) throw new Error('The origin remote must be a GitHub repository (https://github.com/OWNER/REPO or git@github.com:OWNER/REPO.git).');
  return { owner: match[1], repo: match[2], fullName: `${match[1]}/${match[2]}` };
}
export async function detectRepository(cwd: string, execute: Run = run): Promise<Repository> {
  try {
    const root = (await execute('git', ['rev-parse', '--show-toplevel'], { cwd })).stdout.trim();
    if (!root) throw new Error('Could not determine repository root.');
    return { ...parseGitHubRemote((await execute('git', ['remote', 'get-url', 'origin'], { cwd: root })).stdout), root };
  }
  catch (error) { throw new Error(`Run shrimp init inside a GitHub checkout with an origin remote. ${error instanceof Error ? error.message : ''}`); }
}
