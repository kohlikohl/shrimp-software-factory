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

Shrimp stores its own profile in `$XDG_CONFIG_HOME/shrimp` (or `~/.config/shrimp`; override with `SHRIMP_CONFIG_DIR`). Sensitive credentials in `auth.json` and non-sensitive host metadata in `settings.json` are written atomically with owner-only permissions (0700 directory, 0600 files). OpenAI records include its issued client ID, stable host ID, validated account identity, ID/access/refresh tokens, scopes, and expiry. Tokens are not logged. The files are permission-restricted but not OS-keychain encrypted. Cloudflare tokens remain under Wrangler's control; Shrimp stores only the selected account ID. Install Wrangler separately (`npm install -g wrangler`) and authenticate through its supported login flow.

**Authentication implementation:** GitHub App registration uses the official Manifest flow and Octokit's GitHub App SDK; the app is private, asks only for the listed repo permissions, and disables webhooks. ChatGPT sign-in uses OpenAI's current official SIWC dynamic-client flow with loopback callback, state, nonce, PKCE, signed ID-token verification, direct-plan scope validation, and refresh-token rotation. The stable host ID is stored separately in `settings.json`. Shrimp uses the public `https://api.openai.com/v1/models` catalog and one short `store: false`, streamed Responses request to verify access; this consumes a small amount of the user's plan usage.

**Pi compatibility note:** We inspected Pi's current `openai-codex` auth implementation. Its bundled flow uses a fixed client ID and does not send the current SIWC-required `ext_agent_host_id` or the dynamic issued-client registration flow, so it cannot satisfy these requirements as-is. Shrimp therefore owns its SIWC profile and uses OpenAI's documented public OAuth/Responses endpoints. No rotating refresh token is copied into or shared with the user's Pi profile. A future Pi runtime must consume the stored SIWC credentials through a compatible provider integration.

Cloudflare behavior depends on Wrangler's `whoami --json` output. No GitHub, OpenAI, or Cloudflare flow has been verified against live credentials; automated tests mock external provider interactions.

## Manual validation

1. Run `shrimp auth login github`; the local loopback callback opens the official GitHub Manifest registration flow. Register the private app, install it on selected repositories, then return to the terminal for repository access validation. Confirm `shrimp auth status` does not expose secrets.
2. Confirm `shrimp auth logout github` reports local removal and does not claim to revoke or delete the GitHub App. Reauthenticate to verify an existing valid app is reused.
3. Install Wrangler and run `shrimp auth login cloudflare`; complete browser login, select an account, and verify `shrimp auth status`. Logout removes Shrimp's account selection only.
4. Run `shrimp auth login openai`; approve the ChatGPT plan-use permission. Shrimp validates the token/ID-token scopes and identity, refreshes rotating tokens as needed, lists account-available models, and sends one minimal non-stored Responses request. No OpenAI API key fallback is offered.

## Development

- `npm run build` — compile TypeScript
- `npm run typecheck` — type-check
- `npm test` — automated tests
- `npm run lint` — currently runs TypeScript's no-emit checks
