#!/usr/bin/env node
import { Command } from 'commander';
import { formatError, heading, success, warning } from './output.js';
import { confirm } from '@inquirer/prompts';
import { FileCredentialStore } from './storage.js';
import { CloudflareProvider, providerId } from './auth/providers.js';
import { detectRepository, onboard } from './init/index.js';
import { GitHubProvider } from './auth/github.js';
import { OpenAIProvider } from './auth/openai.js';
import type { AuthProvider, ProviderId } from './auth/types.js';
import { preparePrompt } from './prepare.js';
import { browserSmoke } from './browser.js';

const store = new FileCredentialStore();
const providers: Record<ProviderId, AuthProvider> = { github: new GitHubProvider(store), openai: new OpenAIProvider(store), cloudflare: new CloudflareProvider(store) };
const program = new Command();
program.name('shrimp').description('Self-hosted event-driven software factory').version('0.1.0');
program.command('init').description('Authenticate integrations and deploy your software factory').action(async () => {
  const repository = await detectRepository(process.cwd());
  console.log(`\n${heading('🦐 Welcome to Shrimp Software Factory')}\n`);
  const steps: ProviderId[] = ['cloudflare', 'openai'];
  const names: Record<ProviderId, string> = { github: 'GitHub', openai: 'OpenAI', cloudflare: 'Cloudflare' };
  for (let i = 0; i < steps.length; i++) {
    const provider = providers[steps[i]];
    console.log(heading(`Step ${i + 1}/2 — ${names[steps[i]]}`));
    if (await provider.validate()) { console.log(success('  ✓ Existing authentication validated') + '\n'); continue; }
    try { await provider.authenticate(); if (!await provider.validate()) throw new Error('Credential validation failed.'); console.log(success('  ✓ Authentication validated') + '\n'); }
    catch (error) { if (error instanceof Error && error.name === 'ExitPromptError') { console.log('\n' + warning('Authentication cancelled. Run `shrimp init` to resume.')); return; } throw error; }
  }
  console.log(heading('Deploy infrastructure, then create or resume the GitHub App') + '\n');
  await onboard(store, repository, { authenticateGitHub: async webhookUrl => {
    if (!await providers.github.validate()) await providers.github.authenticate({ webhookUrl });
    if (!await providers.github.validate()) throw new Error('GitHub credential validation failed.');
  } });
});
const install = program.command('install').description('Print setup instructions for an agent to follow in the target repository');
install.command('visual-verification').description('Print a repo-specific prompt to prepare the app for browser QA (read-only)')
  .option('--path <directory>', 'Target repository directory', '.')
  .action(async options => { process.stdout.write(await preparePrompt(options.path)); });
const browser = program.command('browser').description('Verify managed browser infrastructure');
browser.command('smoke').description('Test the built-in fixture through an authenticated Sandbox preview (not your app)')
  .option('--output <file>', 'Save the private screenshot locally; never overwrite an existing file')
  .action(async options => { const result = await browserSmoke(store, { output: options.output }); console.log(JSON.stringify(result, null, 2)); });
const auth = program.command('auth').description('Manage provider authentication');
auth.command('status').description('Show authentication status').action(async () => { for (const id of ['github', 'openai', 'cloudflare'] as ProviderId[]) { const s = await providers[id].status(); console.log(`${id}: ${s.authenticated ? 'authenticated' : 'not authenticated'}${s.detail ? ` (${s.detail})` : ''}`); } });
auth.command('login <provider>').description('Authenticate a provider').action(async name => { const p = providers[providerId(name)]; await p.authenticate({ force: true }); if (!await p.validate()) throw new Error('Credential validation failed.'); console.log(`${p.id} authentication validated.`); });
auth.command('logout <provider>').description('Remove locally stored Shrimp authentication').action(async name => { const id = providerId(name); if (!await confirm({ message: `Remove Shrimp's local ${id} configuration? This does not revoke provider credentials.` })) return; await providers[id].logout(); console.log(`Removed local ${id} configuration. Provider-side credentials were not revoked.`); });
program.parseAsync().catch(error => { const msg = error instanceof Error && error.name === 'ExitPromptError' ? 'Cancelled.' : error instanceof Error ? error.message : 'Unexpected error'; console.error(formatError(msg)); process.exitCode = 1; });
