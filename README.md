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

**Current limitations:** GitHub App Manifest registration and Sign in with ChatGPT are intentionally not implemented in this initial CLI foundation. The CLI returns explicit unsupported-flow errors; it does not substitute GitHub PATs or OpenAI API keys. ChatGPT OAuth must be implemented against the official SIWC integration and Pi's supported OAuth APIs, with an independent Shrimp profile; no real OpenAI or GitHub flow is claimed verified. Cloudflare behavior depends on Wrangler's `whoami --json` output and is not claimed verified against a live account. No credentials are needed for tests.

## Manual validation

1. Install Wrangler and run `shrimp auth login cloudflare`; complete browser login, select an account, then check `shrimp auth status`.
2. Confirm `shrimp auth logout cloudflare` reports local removal and leaves Wrangler's login intact.
3. Run `shrimp init` again to verify validated steps are skipped. GitHub and ChatGPT flows remain blocked as described above.

## Development

- `npm run build` — compile TypeScript
- `npm run typecheck` — type-check
- `npm test` — automated tests
- `npm run lint` — currently runs TypeScript's no-emit checks
