# Keep the server version aligned with @cloudflare/sandbox. Copy its standalone
# control server, not the full image's duplicate Node/Bun, tunneling or FUSE tools.
FROM cloudflare/sandbox:0.12.14 AS sandbox-server

FROM node:24.22.3-bookworm-slim AS pi-build
# Node's release binary contains debug symbols. Strip only Node, never the Bun-
# compiled Sandbox server (whose executable includes an appended application).
RUN apt-get update && apt-get install -y --no-install-recommends binutils \
    && strip --strip-unneeded /usr/local/bin/node
WORKDIR /opt/pi
RUN npm init -y \
    && npm install --omit=dev --no-audit --no-fund --save-exact @earendil-works/pi-coding-agent@1.5.2 \
    && find node_modules -type f -name '*.map' -delete

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       bash ca-certificates git libstdc++6 passwd procps util-linux \
    && useradd --create-home --shell /bin/bash shrimp \
    && mkdir -p /workspace \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb
# Copy only runtime artifacts: no npm cache, compiler, Node headers, Yarn,
# duplicate runtime, or build dependencies enter the final image.
COPY --from=pi-build /usr/local/bin/node /usr/local/bin/node
COPY --from=pi-build /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=pi-build /opt/pi /opt/pi
COPY --from=sandbox-server /container-server /container-server
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s /opt/pi/node_modules/.bin/pi /usr/local/bin/pi \
    && chmod -R a+rX /opt/pi
# This pipeline uses command/file APIs, not optional code-interpreter pools,
# tunnels, snapshots or bucket mounts. Pi itself runs entirely on Node.
ENV SANDBOX_VERSION=0.12.14 \
    PYTHON_POOL_MIN_SIZE=0 \
    JAVASCRIPT_POOL_MIN_SIZE=0 \
    TYPESCRIPT_POOL_MIN_SIZE=0
# 3000 is the Sandbox control plane; the built-in browser fixture uses 8080.
# Declaring both also permits forwarding in local container development.
EXPOSE 3000 8080
# Host commands stay root; agent execution drops to shrimp as hygiene only.
# GitHub write credentials belong exclusively to a separate publisher instance.
# Trusted Worker writes the runner and expiring access credentials at runtime.
WORKDIR /workspace
ENTRYPOINT ["/container-server/sandbox"]
