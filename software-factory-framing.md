# Software Factory — Project Framing

## Vision

Build an open-source, deployable agentic software factory that runs on Cloudflare and turns GitHub issues into validated, production-ready software changes. Any developer should be able to connect an existing repository with minimal setup, define their development workflow in a configuration file, and let the factory operate remotely.

## Goals

- **Minimal onboarding:** Deploy into the user's own Cloudflare account, authorize GitHub, connect an AI provider, and add a `factory.yaml` to the target repository.
- **End-to-end automation:** Plan, implement, review, test, create PRs, validate deployments, and recover from build or production failures.
- **Engineering quality:** Combine deterministic tests with independent agent reviews, including UI consistency and visual regression checks.
- **Low operating cost:** Scale execution to zero when idle; avoid GitHub Actions and dedicated servers. Users bring their own cloud and model credentials.
- **Reusability:** Support multiple repositories, configurable agent roles, reusable workflow presets, and extensible provider integrations.

## Architecture

| Component | Responsibility |
| --- | --- |
| [Flue](https://github.com/withastro/flue) + Pi | Agent execution, specialized roles, skills, and agent sessions |
| [Cloudflare CI](https://github.com/cloudflare/ci) | Deterministic build, lint, type-check and test pipelines |
| Cloudflare Workers + Workflows | GitHub webhook intake, durable coordination, retries and approval gates |
| Cloudflare Sandbox | Isolated, on-demand development and validation environments |
| Playwright + Browser Run (optional) | E2E testing, screenshots and visual validation |
| Cloudflare R2 | Execution artifacts, reports and session persistence |
| GitHub App | Scoped repository access, issue triggers, PRs and status checks |
| Vercel | Initial deployment provider; preview validation and production recovery |

## Development lifecycle

```mermaid
flowchart TD
    A[GitHub issue or incident] --> B[Cloudflare workflow]
    B --> C[Flue / Pi: plan and implement]
    C --> D[Review and CI / E2E validation]
    D -->|Fail| C
    D -->|Pass| E[GitHub pull request]
    E --> F[Preview deployment and validation]
    F -->|Fail| C
    F -->|Pass| G[Approval or policy-based merge]
    G --> H[Production deployment and monitoring]
    H -->|Incident| A
```

## Distribution and safety

Ship a versioned factory distribution with a guided Cloudflare installer, GitHub App onboarding, configuration schema and opinionated presets. Keep application-specific instructions, test commands and workflow preferences in the consumer repository; keep secrets and enforced release policies outside agent-writable configuration. Use isolated execution, scoped credentials, bounded retries and budgets, and human approval for sensitive changes.

## Initial milestone

Deliver a working GitHub issue-to-PR pipeline using Flue, Pi, Cloudflare Sandbox and CI, with the eczema app as the first consumer. Prove portability by onboarding an unrelated repository in a separate account. Then add visual validation, automated deployment and incident recovery.

**Open technical questions:** Validate Flue and Cloudflare CI interoperability, Playwright execution, and automated cross-account provisioning before committing to a one-click installation experience. The architecture is proposed, not yet integration-tested.
