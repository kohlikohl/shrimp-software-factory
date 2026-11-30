# Trusted Pi configuration

These are native Pi agent-directory assets. `src/runtime/pi-config.ts` embeds identical defaults so Cloudflare Worker bundles need no filesystem access. The parity test must pass whenever an asset changes.

`factory.yaml` optionally accepts:

```yaml
pi:
  settings:
    defaultProvider: openai
    defaultModel: gpt-6.1-sol
    defaultThinkingLevel: medium
  systemPrompt:
    file: .shrimp/SYSTEM.md # or inline: |
  packages:
    - source: npm:@tintinweb/pi-subagents@0.22.1
      extensions: [src/index.ts]
      skills: []
    - source: npm:context-mode
      extensions: [pi/index.js]
      skills: []
  extensions: [.shrimp/custom-extension.ts]
  extensionConfigFiles:
    subagents.json:
      inline: '{"maxConcurrent": 2}'
  agents:
    backend-engineer.md:
      file: .shrimp/backend-engineer.md
```

Settings map directly to native `settings.json` keys. `systemPrompt` replaces `SYSTEM.md`. Packages are native Pi npm package declarations (strings or objects with native resource filters); the package list **replaces**, not appends to, the shipped list. `false` or `[]` disables the shipped packages. Extension paths likewise replace the shipped list; only explicit repository JavaScript/TypeScript files are supported, not implicit directory discovery. They are copied beneath `resources/` and registered in native settings. Relative imports must be self-contained; additional local dependency trees are not copied implicitly. npm packages are recommended for multi-file extensions.

Extension configuration maps plain JSON filenames to inline/file sources, replacing those files entirely. Core settings, credentials, trust, model, MCP, and keybinding filenames are reserved. Agent maps use plain `.md` filenames and native pi-subagents YAML frontmatter/body format; matching filenames replace defaults and other filenames add agents. `agents: false` removes all shipped agent Markdown files. To disable one agent, override its file with native `enabled: false` frontmatter. Each text source must specify exactly one of `inline` or `file`.

Paths must be canonical relative POSIX paths: no absolute paths, traversal, empty/dot segments, backslashes, control characters, glob repository paths, or `.git*` segments. The resolver limits individual contents to 256 KiB; factory.yaml and GitHub-fetched blobs additionally have a 64 KiB transport limit. Referenced blobs must resolve to file contents in the trusted base commit.

## Runner contract

- `referencedPiFiles(config.pi): string[]` enumerates repository blob paths to load from the **same trusted base commit as factory.yaml**.
- `resolvePiConfig(config.pi, trustedFiles = {}): { settings, files }` resolves the overlay synchronously. `trustedFiles` is a read-only `Record<string, string>` of those base-commit blobs. Missing blobs fail closed; there is no filesystem/cwd fallback.
- `files` is an agent-directory-relative UTF-8 file map including `settings.json`, `SYSTEM.md`, `subagents.json`, agent Markdown, and custom resources/configs. Materialize in a fresh trusted agent directory, never in the issue checkout.
- `settings` is the parsed native settings object, including native npm declarations. Pi's package manager/resource loader must install/resolve them; the resolver performs no downloads.
- The runner must separately prevent issue-branch `.pi`, `.agents`, and context files from overriding trusted configuration. Choosing an isolated agent directory alone does not suppress project resource discovery.

## Package conventions verified against npm

`@tintinweb/pi-subagents@0.22.1` declares `pi.extensions: ["./src/index.ts"]`. It discovers native Markdown agents under `$PI_CODING_AGENT_DIR/agents` and global config at `$PI_CODING_AGENT_DIR/subagents.json`.

`context-mode` declares `pi.extensions: ["./pi/index.js"]` (not the package's main/OpenCode entry) and `pi.skills: ["./pi/skills"]`. Defaults intentionally load only its native Pi extension, without an MCP wrapper. The requested `npm:context-mode` follows npm's current version; its latest inspected release, 2.2.4, requires Node >=24.15.0. The sandbox runtime must satisfy that requirement. Only subagents is version-pinned by default.
