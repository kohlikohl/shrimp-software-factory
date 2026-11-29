# Shrimp Software Factory

A self-hosted, event-driven software factory foundation. Phase 2 connects GitHub issues to durable Cloudflare Workflows. It **does not write code, run agents, open PRs, or deploy consumer applications**.

## Install and initialize

Requires Node.js **22.12+**, npm, Git, a GitHub repository, and a Cloudflare account with Workers, Queues, D1, and Workflows available (billing may be required). Register a Cloudflare `workers.dev` subdomain before initialization.

```sh
npm install -g shrimp-software-factory
cd my-project
shrimp init
```

From a source checkout: `npm ci && npm run build && npm link`.

`shrimp init` detects the GitHub remote and authenticates with Cloudflare (reusing validated authentication), then deploys and checks infrastructure health **before creating a new GitHub App**. The App manifest uses the actual deployed Worker webhook URL with the webhook Active. Shrimp then guides App installation, uploads GitHub runtime secrets, and registers the repository. Initialization also creates missing labels and `factory.yaml` and checks connectivity. There is no separate `connect` command. Repeat the command after a failure, or run it in a second repository to reuse the deployment. Existing repository configuration and labels are not overwritten.

New GitHub Apps request metadata read, contents read, and issues write permissions and subscribe to issue events. GitHub's early App-creation ping can fail before runtime secrets are configured; it is not automatically replayed. Infrastructure health and initialization success do not verify live webhook delivery.

An existing App/profile keeps its App ID and infrastructure resources. Legacy webhooks may need migration to the Worker URL and manual activation: follow the CLI's instructions, check **General settings > Webhook > Active** and save (GitHub hides event subscriptions when inactive), then check **Permissions & events > Issues** and approve installation permission changes. Rerun initialization as needed. GitHub's App hook API cannot toggle or read activation; any requested human confirmation is not live proof of delivery and is not required for every new setup. A GitHub App has **one app-wide webhook URL**: Shrimp refuses to take over a foreign endpoint. Use a separate App/profile for an independent deployment.

Commit and push `factory.yaml` to the repository's **default branch** before triggering a run:

```yaml
version: 1

triggers:
  issues:
    enabled: true
    label: shrimp:ready

execution:
  maxConcurrentRuns: 1
  maxRetries: 3

workflow:
  preset: issue-to-pr

approval:
  merge: manual
```

The versioned parser rejects malformed YAML and unsupported configuration; the editor-facing schema is `schemas/factory.v1.schema.json`. Concurrency is bounded to 1–10 and retries to 0–10. Retry limits apply to durable Workflow steps, not new run records. Future configuration features require an explicit schema extension/version rather than silently accepting unknown keys. Configuration is repository-specific, contains no credentials, and cannot change enforced lifecycle labels or provider security policies. `issue-to-pr` is a future execution preset; this phase only validates the infrastructure.

## First run

1. Commit and push `factory.yaml` to the default branch.
2. Open a GitHub issue and add `shrimp:ready` (or your configured trigger label).
3. Look for a comment confirming that Shrimp picked up the issue, including the run ID.
4. The validation workflow adds and removes `shrimp:in-progress` and records completion in D1. It deliberately does **not** apply `shrimp:done` or `shrimp:review`.

Initialization creates missing labels: `shrimp:ready`, `shrimp:in-progress`, `shrimp:review`, `shrimp:blocked`, `shrimp:failed`, and `shrimp:done`. No dashboard is needed. Merely opening an unlabeled issue does not start a run. Closing an issue or removing its trigger label prevents pending work from starting; active cancellation is not implemented.

**Phase 2 rerun policy:** there is at most one lifetime run record per repository/issue, including blocked, cancelled, and failed records. Later edits, reopenings, and label changes cannot start another run for that issue. This intentionally prevents lifecycle webhooks from creating duplicate/recursive runs. Workflow steps retry automatically within that run; after terminal failure, use a new issue for a fresh validation run. An explicit, safe rerun/trigger-generation policy remains future work.

## Architecture

```text
GitHub App → Worker webhook → Cloudflare Queue → issue dispatcher
                                                    ↓
                                            Cloudflare Workflow
                                                    ↓
                                          future execution runtime
                          D1: repositories, deliveries, runs
```

All runtime infrastructure runs in your own Cloudflare account, with no dedicated server or continuously running local process. One deployment supports multiple registered repositories.

- **Intake:** validates HMAC over the original request body, checks repository/installation registration, filters supported issue actions, and awaits durable queue delivery before acknowledgment.
- **Dispatcher:** fetches the current GitHub issue and default-branch configuration, deduplicates deliveries, reserves concurrency atomically in D1, and starts deterministic workflow instances. Pending work and interrupted starts are recovered by scheduled reconciliation.
- **Workflow:** uses durable steps and short-lived GitHub installation tokens, posts a run-marked confirmation comment, manages the in-progress label, and persists final status. Terminal failures are recorded and surfaced with `shrimp:failed`.
- **Persistence:** SQL migrations are version-controlled under `src/runtime/migrations`. Repository registration is performed using authenticated Cloudflare deployment tooling, not a public registration endpoint.

GitHub issue text is untrusted data, not instructions to execute. This phase does not execute repository code. Repository configuration does not grant access to another repository's credentials or state.

## Authentication and credentials

```sh
shrimp auth status
shrimp auth login github
shrimp auth login openai
shrimp auth login cloudflare
shrimp auth logout cloudflare
```

Shrimp reuses its existing authentication implementations:

- **GitHub:** official App Manifest registration and Octokit's GitHub App SDK. Runtime secrets contain the App ID, private key, and webhook secret; installation tokens are generated on demand and are not persisted as permanent credentials. Standalone `shrimp auth login github` can resume an existing App's authentication or installation. For a first-time App, use `shrimp init` so infrastructure and the real webhook endpoint exist before App creation.
- **OpenAI/Codex:** existing official SIWC dynamic-client sign-in with state, nonce, PKCE, signed ID-token verification, and serialized refresh-token rotation. Validation includes a small, non-stored Responses request that can consume plan usage. No API-key fallback or duplicate Pi profile is introduced. **OpenAI credentials stay local because this phase has no AI execution.**
- **Cloudflare:** Wrangler's supported login/account-selection flow. Deployment credentials remain managed locally by Wrangler; they are not uploaded to the Worker.

Local profile: `$XDG_CONFIG_HOME/shrimp` or `~/.config/shrimp`; override with `SHRIMP_CONFIG_DIR`. Credentials and deployment metadata use atomic, owner-only files (directory 0700, files 0600), not OS-keychain encryption. Keep this profile to resume provisioning and reuse its deployment. `auth logout` removes local provider configuration, not provider-side resources or credentials. Do not commit the local profile, Wrangler credentials, or private keys.

## Troubleshooting

- **No repository detected:** run inside a Git checkout with a GitHub `origin` remote. GitHub Enterprise/custom hosts are not supported.
- **Missing repository access:** install the App on the target repository and accept updated permissions; rerun `shrimp init`.
- **Missing `workers.dev` subdomain:** complete Workers onboarding and register your account's subdomain in the [Cloudflare dashboard](https://dash.cloudflare.com/), then rerun `shrimp init`.
- **Webhook conflict:** do not overwrite another deployment's endpoint. Use its original local Shrimp profile or a separate GitHub App for a new deployment.
- **Provisioning interrupted:** rerun `shrimp init` with the same profile and Cloudflare account. Do not delete the profile to retry. Resource creation/deployment may incur Cloudflare charges.
- **No issue comment:** verify the config is pushed to the default branch, the issue is open and labeled, the App has issues-write permission, and GitHub App settings → Advanced → Recent Deliveries shows successful delivery. Check Cloudflare Worker logs, Queues, Workflows, and D1 run records for matching IDs. Do not paste secret-bearing diagnostic output into issues.
- **Pending run:** the repository may be at its concurrency limit. Scheduled reconciliation retries pending work; closing the issue or removing the trigger label prevents admission.
- **Failed workflow:** inspect the persisted run status and Cloudflare workflow logs. Restore configuration/permissions before opening a new validation issue; terminal issues cannot currently be rerun. Do not apply `shrimp:done` manually expecting it to represent generated code in this phase.

## Development and validation

```sh
npm ci
npm run typecheck
npm test
npm run lint
npm pack --dry-run
```

`npm test` builds first, then runs Node's test runner. Tests use temporary local profiles, mocked provider/Cloudflare interfaces, and native local `workerd`/Miniflare runtime tests. The production Wrangler bundle is exercised with real local D1, Queue and Workflow bindings, mocked GitHub HTTP, confirmation-comment response-loss retry, and terminal failure cleanup. They must not require live credentials. Database migrations and Worker assets ship with the npm package.

### Manual end-to-end checklist (requires live accounts)

1. Use a disposable repository and Cloudflare account/profile. Run `shrimp init`, finish provider sign-ins, and verify the summary URL and App endpoint match.
2. Confirm Cloudflare contains one Worker, queue, D1 database, Workflow binding, recovery schedule, and only required runtime secrets. Verify no OpenAI or Cloudflare deployment token was uploaded.
3. Commit/push `factory.yaml`; add `shrimp:ready` to an open issue. Observe the workflow, one confirmation comment, label cleanup, and the final D1 run state.
4. Redeliver the same GitHub delivery. Confirm it does not create another run/comment. Send an unsigned request to the webhook and confirm rejection.
5. With concurrency one, trigger two issues; verify one stays pending until capacity is available. Remove its label or close it before admission and verify it does not start.
6. Interrupt initialization and rerun with the same profile. Then initialize a second repository; confirm both registrations share infrastructure and App endpoint.
7. Break configuration or permissions and inspect failure/retry behavior and persisted error state. Restore access afterward.

**Validation boundary:** live GitHub, OpenAI, and Cloudflare provisioning/event flow has not been verified in this implementation session. Local native Workflow/D1 tests, mocks, and bundle validation do not prove account entitlements, OAuth consent, production delivery, or deployment permissions. Complete the manual checklist before treating a deployment as production-ready.
