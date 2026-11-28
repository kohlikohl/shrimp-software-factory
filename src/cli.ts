#!/usr/bin/env node
import { Command } from 'commander';
import { confirm } from '@inquirer/prompts';
import { FileCredentialStore } from './storage.js';
import { CloudflareProvider, providerId, UnsupportedProvider } from './auth/providers.js';
import { GitHubProvider } from './auth/github.js';
import { OpenAIProvider } from './auth/openai.js';
import type { AuthProvider, ProviderId } from './auth/types.js';

const store = new FileCredentialStore();
const providers: Record<ProviderId, AuthProvider> = { github: new GitHubProvider(store), openai: new OpenAIProvider(store), cloudflare: new CloudflareProvider(store) };
const program = new Command();
program.name('shrimp').description('Self-hosted software factory authentication CLI').version('0.1.0');
program.command('init').description('Authenticate required integrations').action(async () => {
  console.log('\n🦐 Welcome to Shrimp Software Factory\n');
  const steps: ProviderId[] = ['github', 'openai', 'cloudflare'];
  for (let i = 0; i < steps.length; i++) {
    const provider = providers[steps[i]];
    console.log(`Step ${i + 1}/3 — ${steps[i][0].toUpperCase()}${steps[i].slice(1)}`);
    if (await provider.validate()) { console.log('  ✓ Existing authentication validated\n'); continue; }
    try { await provider.authenticate(); if (!await provider.validate()) throw new Error('Credential validation failed.'); console.log('  ✓ Authentication validated\n'); }
    catch (error) { if (error instanceof Error && error.name === 'ExitPromptError') { console.log('\nAuthentication cancelled. Run `shrimp init` to resume.'); return; } throw error; }
  }
  console.log('Authentication complete.\nShrimp is ready for infrastructure provisioning.');
});
const auth = program.command('auth').description('Manage provider authentication');
auth.command('status').description('Show authentication status').action(async () => { for (const id of ['github', 'openai', 'cloudflare'] as ProviderId[]) { const s = await providers[id].status(); console.log(`${id}: ${s.authenticated ? 'authenticated' : 'not authenticated'}${s.detail ? ` (${s.detail})` : ''}`); } });
auth.command('login <provider>').description('Authenticate a provider').action(async name => { const p = providers[providerId(name)]; await p.authenticate({ force: true }); if (!await p.validate()) throw new Error('Credential validation failed.'); console.log(`${p.id} authentication validated.`); });
auth.command('logout <provider>').description('Remove locally stored Shrimp authentication').action(async name => { const id = providerId(name); if (!await confirm({ message: `Remove Shrimp's local ${id} configuration? This does not revoke provider credentials.` })) return; await providers[id].logout(); console.log(`Removed local ${id} configuration. Provider-side credentials were not revoked.`); });
program.parseAsync().catch(error => { const msg = error instanceof Error && error.name === 'ExitPromptError' ? 'Cancelled.' : error instanceof Error ? error.message : 'Unexpected error'; console.error(`Error: ${msg}`); process.exitCode = 1; });
