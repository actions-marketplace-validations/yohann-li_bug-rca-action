# Ephemeral Bug RCA sandbox image supporting local and remote Docker builds.
FROM node:24-bookworm-slim

# Browser tooling versions are passed via --build-arg by build-remote.sh; AI/LLM, ACP, and MCP SDK dependencies track latest stable releases.
ARG PLAYWRIGHT_MCP_VERSION
ARG PLAYWRIGHT_VERSION
ARG PNPM_VERSION=11.7.0
ARG DEBIAN_MIRROR=http://deb.debian.org

RUN test -n "$PLAYWRIGHT_MCP_VERSION" && test -n "$PLAYWRIGHT_VERSION" \
 || { echo "Missing PLAYWRIGHT_MCP_VERSION / PLAYWRIGHT_VERSION: build with build-remote.sh" >&2; exit 1; }

RUN sed -i "s@http://deb.debian.org@${DEBIAN_MIRROR}@g" /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=30 update \
 && apt-get install -y --no-install-recommends git openssh-client netcat-openbsd ca-certificates curl jq procps ripgrep tini util-linux bubblewrap \
 && rm -rf /var/lib/apt/lists/*

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# Pin pnpm via corepack; keep COREPACK_HOME in the image layer because /home/node is an empty tmpfs and the root filesystem is read-only at runtime.
ENV COREPACK_HOME=/opt/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
COPY acpx/package.json acpx/package-lock.json /opt/rca/acpx/
ARG RCA_INSTALL_CHROMIUM=1
ARG ACPX_REFRESH
RUN test -n "$ACPX_REFRESH" \
      || { echo 'Missing ACPX_REFRESH: use build-remote.sh to refresh acpx dependencies' >&2; exit 1; }; \
    npm install --prefix /opt/rca/acpx --package-lock-only --save-exact --ignore-scripts --prefer-online \
      --no-audit --no-fund --fetch-timeout=60000 --fetch-retries=1 --cache /tmp/rca-acpx-npm-cache \
      acpx@latest @agentclientprotocol/claude-agent-acp@latest @agentclientprotocol/codex-acp@latest \
      @anthropic-ai/claude-code@latest @openai/codex@latest @modelcontextprotocol/sdk@latest \
      "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" "playwright@${PLAYWRIGHT_VERSION}" \
 && npm ci --prefix /opt/rca/acpx --no-audit --no-fund \
      --fetch-timeout=60000 --fetch-retries=1 --cache /tmp/rca-acpx-npm-cache \
 && ln -s /opt/rca/acpx/node_modules/.bin/claude /usr/local/bin/claude \
 && ln -s /opt/rca/acpx/node_modules/.bin/codex /usr/local/bin/codex \
 && codex --version \
 && claude --version \
 && node -e 'const path = require("node:path"); const mcp = require.resolve("@playwright/mcp", { paths: ["/opt/rca/acpx"] }); const browser = require.resolve("playwright/package.json", { paths: [path.dirname(mcp)] }); if (require(browser).version !== process.argv[1]) throw Error("Playwright MCP and Chromium installer use different Playwright versions");' "$PLAYWRIGHT_VERSION" \
 && { test "$RCA_INSTALL_CHROMIUM" = 0 || /opt/rca/acpx/node_modules/.bin/playwright install --with-deps chromium; } \
 && chmod -R a+rX /opt/rca/acpx \
 && npm cache clean --cache /tmp/rca-acpx-npm-cache --force

RUN corepack enable \
 && corepack prepare "pnpm@${PNPM_VERSION}" --activate \
 && chmod -R a+rX /opt/corepack

COPY playwright-mcp.json /etc/rca/
COPY entrypoint.sh prepare-repo.sh /usr/local/bin/
COPY repos/ /etc/rca/repos/
# .gitattributes enforces LF; strip CR defensively when building from Windows workspaces.
RUN sed -i 's/\r$//' /usr/local/bin/*.sh \
 && find /etc/rca/repos -name '*.sh' -exec sed -i 's/\r$//' {} + \
 && chmod 0555 /usr/local/bin/entrypoint.sh /usr/local/bin/prepare-repo.sh \
 && find /etc/rca/repos -name '*.sh' -exec chmod 0555 {} + \
 && mkdir -p /workspace /seed \
 && chown node:node /workspace

ENV NODE_PATH=/opt/rca/acpx/node_modules \
    HOME=/home/node \
    XDG_DATA_HOME=/workspace/.rca/runtime/data \
    XDG_CACHE_HOME=/workspace/.rca/runtime/cache \
    XDG_CONFIG_HOME=/workspace/.rca/runtime/config \
    XDG_STATE_HOME=/workspace/.rca/runtime/state \
    TMPDIR=/workspace/.rca/runtime/tmp \
    npm_config_cache=/workspace/.rca/runtime/npm-cache \
    npm_config_store_dir=/workspace/.rca/runtime/pnpm-store \
    npm_config_ignore_scripts=true \
    HUSKY=0

USER node
WORKDIR /workspace
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
