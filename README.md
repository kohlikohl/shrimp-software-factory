# Shrimp Software Factory

A self-hosted software factory CLI foundation. This milestone is local authentication only; it does not provision infrastructure or run agents.

## Install and use

Requires Node.js 20+. From a checkout: `npm install && npm run build`, then `npm link` to install the `shrimp` executable locally.

```sh
shrimp --help
shrimp init
shrimp auth status
shrimp auth login cloudflare
shrimp auth logout cloudflare
```

`init` is deterministic and sequential; credentials that validate are skipped, so a later attempt resumes without repeating successful providers. Ctrl-C cancels. `logout` removes only Shrimp's local configuration and does not revoke provider-side credentials.

## Authentication and storage

Shrimp stores its own configuration in `$XDG_CONFIG_HOME/shrimp` (or `~/.config/shrimp`; override with `SHRIMP_CONFIG_DIR`). Files are written atomically with owner-only permissions (0700 directory, 0600 file). Cloudflare tokens remain under Wrangler's control; Shrimp stores only the selected account ID. Install Wrangler separately (`npm install -g wrangler`) and authenticate through its supported login flow.

**Current limitations:** Sign in with ChatGPT is not implemented. The CLI does not substitute GitHub PATs or OpenAI API keys. GitHub App registration uses the official Manifest flow and Octokit's GitHub App SDK; the app is private, asks only for the listed repo permissions, and disables webhooks. Cloudflare behavior depends on Wrangler's `whoami --json` output and is not claimed verified against a live account. GitHub and Cloudflare flows have not been tested against real accounts; no credentials are needed for automated tests.

## Manual validation

1. Run `shrimp auth login github`; the local loopback callback opens the official GitHub Manifest registration flow. Register the private app, install it on selected repositories, then return to the terminal for repository access validation. Confirm `shrimp auth status` does not expose secrets.
2. Confirm `shrimp auth logout github` reports local removal and does not claim to revoke or delete the GitHub App. Reauthenticate to verify an existing valid app is reused.
3. Install Wrangler and run `shrimp auth login cloudflare`; complete browser login, select an account, and verify `shrimp auth status`. Logout removes Shrimp's account selection only.
4. `shrimp auth login openai` currently reports the unsupported SIWC flow; API-key fallback is deliberately disabled.

## Development

- `npm run build` — compile TypeScript
- `npm run typecheck` — type-check
- `npm test` — automated tests
- `npm run lint` — currently runs TypeScript's no-emit checks
