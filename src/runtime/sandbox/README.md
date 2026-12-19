# Minimal issue-to-PR runtime image

The image contains only the factory's runtime requirements:

- Cloudflare Sandbox 0.12.14 standalone control server and its small executor assets.
- Node 24.22.3 (debug symbols stripped), npm, Git, CA certificates, Bash and process/user utilities.
- The complete Pi coding-agent 1.5.2 production installation, without source maps.

A multi-stage build copies these artifacts into Debian Bookworm slim. Build tools, npm download caches, Node headers, Yarn, the base image's duplicate Node/Bun installations, cloudflared and FUSE/mount tools stay out of the final image. Licenses and runtime dependencies are retained. Do not strip the Bun-compiled Sandbox server: its executable contains the application payload.

The factory uses Sandbox command and file APIs, plus bounded HTTP forwarding for the built-in browser smoke fixture. Port **3000 is reserved for the Sandbox control server**; the fixture listens on **8080**, and both ports are declared for local container development. Chromium runs in managed Browser Run, not this image. The Worker authenticates and scopes fixture preview requests before forwarding them; the control plane is never a preview destination. Optional standalone code-interpreter pools, tunnels, filesystem snapshots and bucket mounts are **not** supported by this minimal image. Interpreter pools are disabled explicitly; Pi's TypeScript extensions run on Node and do not need a separate Bun executable. If the factory starts using these additional Sandbox features, add their dependencies deliberately rather than restoring the full base image.

## Build and verify

```sh
docker build --platform linux/amd64 \
  -t shrimp-sandbox:local \
  -f src/runtime/sandbox/Dockerfile src/runtime/sandbox

docker run --rm --platform linux/amd64 --entrypoint /bin/bash \
  shrimp-sandbox:local -c 'node --version && npm --version && git --version && runuser -u shrimp -- pi --version'
```

The measured linux/amd64 build is approximately **179 MB compressed** and **550 MB in uncompressed layers**. Compare like-for-like metrics: registry transfer size, unpacked image size and Docker's total local storage accounting are different. The previous build measured approximately 417 MB compressed and 1.2 GB in uncompressed layers; Docker reported 1.62 GB locally.

Smoke validation also exercised the actual Sandbox server's version/session/command/file APIs and an unprivileged Pi SDK prompt with mocked inference. Both native default extensions loaded; subagent and context-mode tools registered successfully, including SQLite-backed context management. No credentials are baked into any stage or image.
