# Shrimp Software Factory

A self-hosted, event-driven issue-to-PR software factory. Cloudflare Workflows run Pi in isolated Sandboxes, implement labeled GitHub issues, and open pull requests for human review. Shrimp never automatically merges or deploys consumer applications.

## Install and initialize

Requires Node.js **22.12+**, npm, Git, a GitHub repository, and a Cloudflare account on the **Workers Paid plan ($5/month plus usage beyond included allowances)** with Workers, Queues, D1, Workflows, Containers/Sandbox, managed Browser Run, and R2 available. R2 must be enabled for the account; Cloudflare may require billing activation before CLI provisioning can proceed. A free Workers account cannot deploy the Sandbox; Workers Paid is separate from a website's Free/Pro plan. Building the Sandbox image during initialization also requires a running Docker daemon. Register a Cloudflare `workers.dev` subdomain before initialization.

```sh
npm install -g shrimp-software-factory
cd my-project
shrimp init
```

From a source checkout: `npm ci && npm run build && npm link`.

`shrimp init` detects the GitHub remote and authenticates with Cloudflare (reusing validated authentication), then deploys and checks infrastructure health **before creating a new GitHub App**. The App manifest uses the actual deployed Worker webhook URL with the webhook Active. Shrimp then guides App installation, uploads GitHub runtime secrets, and registers the repository. Initialization prints each provisioning stage and its elapsed time, emits a “Still working” update every 15 seconds, and streams Wrangler/Docker deployment output so a long image build does not look frozen. Credential-upload output stays hidden. Initialization also creates missing labels and `factory.yaml` and checks connectivity. There is no separate `connect` command. Repeat the command after a failure, or run it in a second repository to reuse the deployment. Existing repository configuration and labels are not overwritten.

New GitHub Apps request metadata read plus contents, issues, and pull requests write permissions and subscribe to issue events. GitHub's early App-creation ping can fail before runtime secrets are configured; it is not automatically replayed. Infrastructure health and initialization success do not verify live webhook delivery.

An existing App/profile keeps its App ID and infrastructure resources. Legacy webhooks may need migration to the Worker URL and manual activation: follow the CLI's instructions, check **General settings > Webhook > Active** and save (GitHub hides event subscriptions when inactive), then enable **Permissions & events > Repository permissions > Contents: Read and write, Pull requests: Read and write, Issues: Read and write**. Save App settings and approve the requested installation permission update. Existing installations cannot be upgraded silently; the CLI prints the settings/install links and refuses insufficient access. Rerun initialization as needed. GitHub's App hook API cannot toggle or read activation; any requested human confirmation is not live proof of delivery and is not required for every new setup. A GitHub App has **one app-wide webhook URL**: Shrimp refuses to take over a foreign endpoint. Use a separate App/profile for an independent deployment.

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

progress:
  enabled: true
  intervalSeconds: 180

workflow:
  preset: issue-to-pr

approval:
  merge: manual
```

The versioned parser rejects malformed YAML and unsupported configuration; the editor-facing schema is `schemas/factory.v1.schema.json`. Concurrency is bounded to 1–10 and retries to 0–10. Optional `progress` settings default to `enabled: true` and `intervalSeconds: 180`, including when either field is omitted. Set `progress.enabled: false` to disable all factory progress comments (the draft-PR lifecycle remains enabled). The interval must be an integer from 30 to 3600 seconds (inclusive), even when updates are disabled. Retry limits apply to deterministic durable Workflow steps (such as publication, notifications, and cleanup), not new run records. Agent execution is attempted once and is not automatically retried, to avoid repeating untrusted side effects. Future configuration features require an explicit schema extension/version rather than silently accepting unknown keys. Configuration is repository-specific, contains no credentials, and cannot change enforced lifecycle labels or provider security policies. `issue-to-pr` is the execution preset. Pi defaults are version-controlled under [`pi/`](pi/README.md) and included in the npm distribution.

## Visual verification setup

Tell your coding agent:

> Execute `shrimp install visual-verification` and follow the prompt.

```sh
# In the target application checkout (no cloud authentication needed):
shrimp install visual-verification
# Or inspect another directory:
shrimp install visual-verification --path ./my-app
```

This command **prints instructions, not a script**, and does not modify the repository, install dependencies, or deploy infrastructure. It inspects bounded, selected package metadata and known file names without reading credentials or executing repository commands. The agent following the prompt prepares reproducible startup/readiness and disposable test data, documents preview-origin constraints in `SHRIMP_BROWSER.md`, creates app-specific `DESIGN.md` guidance, and adds appropriate browser tests. Review the agent's changes and actual validation results. `SHRIMP_BROWSER.md` is human/agent guidance, not an automatically consumed configuration file; do not add unsupported browser fields to `factory.yaml`.

### Verify managed browser infrastructure

Fresh `shrimp init` provisions a Browser binding, a private deployment-owned R2 bucket with seven-day expiry under `browser/`, and a separate browser administration secret. No custom domain, wildcard DNS, tunnel, local browser installation, or additional server is needed for this first smoke test. Runtime browser access uses the Worker binding; Cloudflare account credentials are not given to the browser or agent. The local browser administration credential stays in Shrimp's owner-only credential profile and is uploaded privately as a Worker secret.

```sh
shrimp init
shrimp browser smoke
# Optionally download the private screenshot; refuses to overwrite an existing file:
shrimp browser smoke --output ./shrimp-browser-smoke.png
```

The smoke test starts a **built-in fixture**, not your repository's application, in a fresh Sandbox on port 8080 (3000 is reserved for Sandbox control). A managed browser reaches it through an authenticated, short-lived path on the existing Worker URL, loads relative assets, performs an interaction, and saves evidence in private R2. Only one smoke run is admitted at a time; unresolved cleanup prevents another launch. Preview authorization is separate from administration, scoped to its run, and revoked during cleanup. Artifacts are available only through authenticated administration routes and expire after seven days. The screenshot/report paths in the CLI JSON are not public URLs. Failed smoke requests report a run ID, fixed execution stage, and safe error code when available; raw exceptions and credentials are never printed.

The smoke has a bounded execution deadline and explicit teardown, with scheduled cleanup recovery. These controls are **not an absolute billing cap**: provider failures or delayed cleanup can extend resource usage. Do not retry repeatedly after an ambiguous failure. Interrupted launches or forwarding requests whose completion cannot be proven retain cleanup debt and block new smoke runs rather than guessing that resources are gone. Sandbox, browser, model, and storage usage have separate billing/allowances.

**Current boundary:** this proves only the infrastructure path when run against a live deployment. It does not yet start consumer apps automatically, give the issue-to-PR QA agent interactive browser tools, evaluate design guidelines, or gate PRs on visual review. The path-prefix fixture proxy is not a general-purpose application preview: real apps still need verified asset, redirect, authentication, and WebSocket handling. The setup prompt prepares the repository for that next milestone without claiming it is already integrated.

## Pi runtime configuration

The shipped native defaults use `openai/gpt-6.1-sol` with medium thinking. Override them in trusted default-branch `factory.yaml`:

```yaml
pi:
  settings:
    defaultProvider: openai
    defaultModel: gpt-6.1-sol
    defaultThinkingLevel: high
  systemPrompt:
    file: .shrimp/SYSTEM.md # alternatively: { inline: "..." }
```

Select a model available to your ChatGPT authorization. `pi.packages` accepts native npm package declarations and replaces the default list; `false` disables it. `pi.extensions` selects explicit repository extension files. `pi.extensionConfigFiles` overlays native extension JSON files and `pi.agents` overlays native Markdown definitions. See [`pi/README.md`](pi/README.md) for complete examples, native entry points and trust rules. Configuration never contains credentials.

## First run

1. Commit and push `factory.yaml` to the default branch.
2. Open a GitHub issue and add `shrimp:ready` (or your configured trigger label).
3. Look for an early draft PR linked to the issue; successful early PR creation does not post routine comments on the issue.
4. The factory attempts an early draft PR containing `Closes #<number>` using an empty placeholder commit. It posts an initial implementation plan on the PR; if GitHub cannot create the draft yet, progress appears on the originating issue until the PR is available.
5. Pi implements the issue on a dedicated feature branch and reports proportionate validation. The factory independently consumes sanitized Pi session events and workflow state to post milestones, delegation/review activity, validation-tool results, blockers, retries, and elapsed execution time. A timer runs even during silent tool calls. One mutable progress comment per run per destination contains the initial plan, current activity, milestones, heartbeats, failures, and completion. Activity changes update it immediately; periodic heartbeats default to every three minutes. Issue fallback retains its single comment when reporting moves to the PR. Retries and recovery reuse the same comment, including the latest legacy sequence-marked comment when upgrading. Tool success is not proof of test coverage or review approval.
6. Publication commits and pushes deterministically, updates the PR summary, applies `shrimp:review`, and marks the draft ready only after successful execution and publication. D1 retains progress markers across retries; cron retries undelivered terminal updates and supplies overdue heartbeats during durable retry backoff (with one-minute cron granularity). Reporting failures do not fail implementation. Failed runs leave drafts unready. The in-progress label and Sandboxes are cleaned up. Review and merge the PR manually.

Initialization creates missing labels: `shrimp:ready`, `shrimp:in-progress`, `shrimp:review`, `shrimp:blocked`, `shrimp:failed`, and `shrimp:done`. No dashboard is needed. Merely opening an unlabeled issue does not start a run. Closing an issue or removing its trigger label prevents pending work from starting; active cancellation is not implemented.

**Rerun policy:** there is at most one lifetime run record per repository/issue, including blocked, cancelled, and failed records. Later edits, reopenings, and label changes cannot start another run for that issue. This intentionally prevents lifecycle webhooks from creating duplicate/recursive runs. Workflow steps retry automatically within that run; after terminal failure, use a new issue for a fresh implementation run. Agent execution is not automatically retried; deterministic publication/notification steps can retry without rerunning the model. An explicit, safe rerun/trigger-generation policy remains future work.

## Architecture

```text
GitHub App → Worker webhook → Cloudflare Queue → issue dispatcher
                                                    ↓
                                            Cloudflare Workflow
                                                    ↓
                                        isolated Pi Sandbox → PR
                          D1: repositories, deliveries, runs
```

All runtime infrastructure runs in your own Cloudflare account, with no dedicated server or continuously running local process. One deployment supports multiple registered repositories.

- **Intake:** validates HMAC over the original request body, checks repository/installation registration, filters supported issue actions, and awaits durable queue delivery before acknowledgment.
- **Dispatcher:** fetches the current GitHub issue and default-branch configuration, deduplicates deliveries, reserves concurrency atomically in D1, and starts deterministic workflow instances. Pending work and interrupted starts are recovered by scheduled reconciliation.
- **Workflow:** freezes issue/configuration and the default-branch commit, executes Pi once (40-minute execution budget), and retries deterministic publication/notification steps. A fresh publisher Sandbox receives a bounded Git bundle, never runs repository code, and alone receives a short-lived GitHub write token. PR creation searches by deterministic head branch, including closed PRs. Terminal failures are recorded and surfaced with `shrimp:failed`; scheduled recovery retries cleanup, undelivered terminal progress comments, and overdue heartbeats for active workflows. Progress uses only factory-owned labels derived from Pi metadata, never raw model reasoning, tool arguments/output, or exception bodies.
- **Pi:** full coding-agent SDK 1.5.2, Node 24.22.3 and Git in a pinned Sandbox image. Native `@tintinweb/pi-subagents@0.22.1:src` and `context-mode:pi` extensions are enabled. Architect, frontend/backend engineer, reviewer and QA definitions inherit the default model; delegation defaults to three concurrent children and one level. Streaming metadata-only execution logs contain the existing run ID, not tool contents or credentials.
- **Persistence:** SQL migrations are version-controlled under `src/runtime/migrations`. Repository registration is performed using authenticated Cloudflare deployment tooling, not a public registration endpoint.

Issue text and tool output are untrusted task data. Repository code/tests execute only inside the per-run agent Sandbox. Executable Pi configuration is loaded only from explicit trusted default-branch configuration, pinned to the same commit as the clone; project extension discovery is disabled. Keep issue-labeling and default-branch configuration access restricted to trusted maintainers. Repository configuration cannot grant access to another repository's credentials or state.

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
- **OpenAI/Codex:** existing official SIWC dynamic-client sign-in with state, nonce, PKCE, signed ID-token verification, and serialized refresh-token rotation. Validation includes a small, non-stored Responses request that can consume plan usage. No API-key fallback or duplicate Pi profile is introduced. Initialization securely provisions the existing delegated authorization as a Worker secret and transfers refresh ownership to a private serialized Durable Object. Agents receive only an expiring access token, never the refresh token, identity token, App key or Cloudflare credentials. The OAuth bearer is stored using Pi's native `api_key` credential envelope for provider `openai`; it remains subscription authorization, **not** a newly created platform API key or API-key billing. Only this provisioned provider can currently execute; other provider selections fail closed.
- **Cloudflare:** Wrangler's supported login/account-selection flow. Deployment credentials remain managed locally by Wrangler; they are not uploaded to the Worker.

Local profile: `$XDG_CONFIG_HOME/shrimp` or `~/.config/shrimp`; override with `SHRIMP_CONFIG_DIR`. Credentials and deployment metadata use atomic, owner-only files (directory 0700, files 0600), not OS-keychain encryption. Keep this profile to resume provisioning and reuse its deployment. `auth logout` removes local provider configuration, not provider-side resources or credentials. Do not commit the local profile, Wrangler credentials, or private keys.

## Troubleshooting

- **No repository detected:** run inside a Git checkout with a GitHub `origin` remote. GitHub Enterprise/custom hosts are not supported.
- **Missing repository access:** install the App on the target repository and accept updated permissions; rerun `shrimp init`.
- **Missing `workers.dev` subdomain:** complete Workers onboarding and register your account's subdomain in the [Cloudflare dashboard](https://dash.cloudflare.com/), then rerun `shrimp init`.
- **Webhook conflict:** do not overwrite another deployment's endpoint. Use its original local Shrimp profile or a separate GitHub App for a new deployment.
- **Browser preview fails with `rpc_serialization_disabled`:** the deployed Worker needs `enable_abortsignal_rpc` to forward deadline-signaled Requests to Sandbox. Rebuild a source checkout with `npm run build`, then rerun `shrimp init` from the application checkout to deploy the current configuration before retrying `shrimp browser smoke`. Real local Workers RPC tests cover both the old failure and cancellation propagation with the flag enabled.
- **Provisioning interrupted:** rerun `shrimp init` with the same profile and Cloudflare account. Do not delete the profile to retry. Resource creation/deployment may incur Cloudflare charges.
- **No progress comment on the PR or fallback issue:** verify the config is pushed to the default branch, the issue is open and labeled, the App has issues-write permission, and GitHub App settings → Advanced → Recent Deliveries shows successful delivery. Check Cloudflare Worker logs, Queues, Workflows, and D1 run records for matching IDs. Do not paste secret-bearing diagnostic output into issues.
- **Pending run:** the repository may be at its concurrency limit. Scheduled reconciliation retries pending work; closing the issue or removing the trigger label prevents admission.
- **Failed workflow:** inspect the persisted run status/outcome and Cloudflare workflow logs by run ID. Restore configuration/permissions before opening a new issue; terminal issues cannot currently be rerun. No-change executions fail and do not mark an existing draft ready for review. Large publication bundles (>32 MiB) fail closed.
- **Credential broker:** once refresh ownership transfers, local commands must not rotate the same refresh token. Ambiguous/failed refresh exchanges stop the broker rather than replay a possibly rotated token; coordinated operator recovery is required. Local logout does not revoke the deployed authorization. Revoke it with OpenAI to stop remote use.
- **Short token lifetime:** the broker requires at least 50 minutes of remaining validity before starting a 40-minute agent execution. It refreshes before the run, not inside the agent. Shorter-lived authorizations fail closed.

## Development and validation

Known follow-up work is tracked in [TODO.md](TODO.md).

```sh
npm ci
npm run typecheck
npm test
npm run lint
npm pack --dry-run
```

`npm test` builds first, then runs Node's test runner. Tests use temporary local profiles, mocked provider/Cloudflare interfaces, and native local `workerd`/Miniflare runtime tests. The production Wrangler bundle is exercised with real local D1, Queue and Workflow bindings, mocked GitHub HTTP, mutable progress-comment response-loss retry, and terminal failure cleanup. They must not require live credentials. Database migrations and Worker assets ship with the npm package. The [minimal Sandbox image](src/runtime/sandbox/README.md) uses a multi-stage build, retaining Node/npm, Git, the standalone Sandbox control server and full Pi production dependencies without duplicate runtimes or build caches. Its measured linux/amd64 payload is about 179 MB compressed (550 MB in uncompressed layers). Optional Sandbox tunnels, interpreter pools, snapshots and bucket mounts are not included; the factory uses command/file APIs and the browser smoke forwards bounded fixture HTTP responses through the Sandbox container API. Chromium runs in managed Browser Run, not the Sandbox image.

### Manual end-to-end checklist (requires live accounts)

1. Use a disposable repository and Cloudflare account/profile. Run `shrimp init`, finish provider sign-ins, and verify the summary URL and App endpoint match.
2. Confirm Cloudflare contains one Worker, queue, D1 database, Workflow binding, recovery schedule, and only required runtime secrets. Verify the OpenAI OAuth seed is stored only as a Worker secret/private broker state and no Cloudflare deployment token was uploaded.
3. Commit/push `factory.yaml`; add `shrimp:ready` to an open issue. Observe the early draft PR linking the issue (or issue progress fallback), its single progress comment updating with the initial plan, live milestones, three-minute heartbeats and completion (without routine issue comments when the early PR succeeds), the ready-for-review transition, `shrimp:review`, label/Sandbox cleanup, and D1 `pr_url`/outcome. Confirm the PR summary names the validation performed.
4. Redeliver the same GitHub delivery. Confirm it does not create another run/comment. Send an unsigned request to the webhook and confirm rejection.
5. With concurrency one, trigger two issues; verify one stays pending until capacity is available. Remove its label or close it before admission and verify it does not start.
6. Interrupt initialization and rerun with the same profile. Then initialize a second repository; confirm both registrations share infrastructure and App endpoint.
7. Break configuration or permissions and inspect failure/retry behavior and persisted error state. Restore access afterward.
8. Run `shrimp browser smoke --output ./smoke.png`. Confirm the fixture interaction succeeds, the private screenshot downloads, unauthenticated preview/artifact requests are denied, and browser/Sandbox resources are cleaned up. Check R2 privacy and lifecycle expiry. Local mocks do not prove this managed-browser-to-Sandbox path.

**Validation boundary:** local Workflow/D1 tests and mocked lifecycle tests do not prove a live issue-to-PR execution. The linux/amd64 Sandbox image was built, Pi's real SDK loaded both native extensions, and a disposable bug fixture was implemented and tested using the existing delegated ChatGPT authorization (no second login or platform API key). A separate SDK lifecycle smoke check used mocked inference. Live preflight found the existing installation still grants only contents read and issues write, with no PR permission. A real PR demonstration remains blocked until its owner upgrades App permissions and approves the installation update; no deployment or PR was claimed.
