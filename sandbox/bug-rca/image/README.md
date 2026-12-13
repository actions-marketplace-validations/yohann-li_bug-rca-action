# Bug RCA acpx Sandbox

Production investigations use `bug-rca-sandbox:acpx`, which can be overridden via `BUG_RCA_ACPX_IMAGE`. All AI/LLM libraries in the image (`acpx`, Claude/Codex ACP adapters, Claude Code CLI, Codex CLI, and `@modelcontextprotocol/sdk`) follow the latest stable releases without pinning versions.

Each investigation creates an ephemeral non-root container on the configured Docker host, clones the pinned `baseSha`, prepares the repository, and launches the analysis controller over `docker exec -i`. The controller starts a persistent entry ACP session under `workspace` via `acpx/runtime`, leaving the coding agent in control of whether and how to use native multi-session collaboration. The image bundles the latest stable releases of Claude Code, Codex CLI, and their ACP adapters.

Build the image remotely:

```bash
PLAYWRIGHT_MCP_VERSION=0.0.83 \
PLAYWRIGHT_VERSION=1.64.0-alpha-1790635538000 \
bash sandbox/bug-rca/image/build-remote.sh <ssh-alias>
```

`build-remote.sh` requires an explicit SSH hostname or alias. The script sends only the Dockerfile, ACP dependency manifest and lockfile, Playwright MCP config, container entrypoint and checkout scripts, and any `repos/<repoKey>.setup.sh` repository setup hooks.

Every build of `bug-rca-sandbox:acpx` resolves `acpx@latest`, the Claude/Codex ACP adapters, Claude Code CLI, Codex CLI, and `@modelcontextprotocol/sdk@latest` online and installs them together with Playwright MCP dependencies under `/opt/rca/acpx`. When invoking `docker build` directly, pass a fresh `ACPX_REFRESH` value on each build to refresh the dependency layer. The build verifies that Playwright MCP and the Chromium installer use the exact same Playwright version.

Local Docker mode can build the same image directly:

```bash
docker build --build-arg ACPX_REFRESH="$(date +%s)" \
  --build-arg PLAYWRIGHT_MCP_VERSION=0.0.83 \
  --build-arg PLAYWRIGHT_VERSION=1.64.0-alpha-1790635538000 \
  -t bug-rca-sandbox:acpx sandbox/bug-rca/image
```

Temporary frontend observability uses Playwright MCP `0.0.83`, the matching Playwright/Chromium build, and the latest stable MCP SDK from the sandbox image. Runtime assets are delivered per run, and standard Trace/HAR capture is enabled via public APIs during reproduction. [Frontend observability](../../../docs/frontend-observability.md)

| File | Purpose |
| --- | --- |
| Dockerfile | Node 24, latest stable `acpx` / Claude Code / Codex CLI / ACP adapters / MCP SDK, Playwright MCP, Chromium, pnpm 11.7.0, util-linux/timeout |
| entrypoint.sh | Verifies seed bundle, performs isolated checkout, prepares the repo, writes `setup.json`, and waits until TTL. The host then validates runner and ACP startup and archives versions. |
| playwright-mcp.json | Chromium and evidence path configuration |
| /seed/.rca-runner/sandbox-collect.cjs | Read-only collector delivered per run; gathers diffs and evidence while excluding dependencies and `.env.local` files |

API keys are injected via Docker `--env-file`. SSH mode streams them over stdin; local Docker writes a restricted temporary env file inside the run workspace and removes it after container creation. Default Claude mode requires explicit `BUG_RCA_CLAUDE_API_KEY`, `BUG_RCA_CLAUDE_BASE_URL`, and `BUG_RCA_CLAUDE_MODEL`, with optional `BUG_RCA_CLAUDE_SCREENSHOT_MODEL` for vision. Codex API-key mode sets `BUG_RCA_AGENT=codex` and requires `BUG_RCA_OPENAI_API_KEY`, `BUG_RCA_OPENAI_BASE_URL`, and `BUG_RCA_OPENAI_MODEL`, with optional `BUG_RCA_CODEX_EFFORT`. Marketplace Action subscription mode uses an isolated temporary Codex credential directory. [Private Codex subscription acceptance](../../../github-action/PUBLISH.md#private-codex-subscription-acceptance)

No HTTP inference server is started, port 4096 is not published, and no SSH port forwarding is opened. The container mounts a read-only seed volume and a per-run workspace volume, with limits of 8 GiB memory (swap disabled), 4 CPUs, 2048 PIDs, and a read-only root filesystem. The pnpm store and npm cache live under `/workspace/.rca/runtime/` and are removed with the workspace volume. The image sets `npm_config_ignore_scripts=true` by default to disable npm/pnpm lifecycle scripts. CLI config and session state are stored in a per-invocation `agent-state` directory, and the container exits automatically when its TTL expires.

Use `BUG_RCA_SANDBOX_MEMORY` and `BUG_RCA_SANDBOX_CPUS` to override the default memory and CPU limits.

The entry session uses isolated state and MCP configuration for the selected agent. Standard Claude analysis uses `bypassPermissions`; standard Codex analysis uses `workspace-write`. Screenshot description uses an empty MCP configuration and rejects any tool calls at runtime. The host assembles and delivers the final report from verified native session records and completion audits.

Archives are written on the host under `archiveRoot/<analysisId>/logs/bug-rca/<analysisId>/<traceId>/`, containing native session and tool records. End-to-end defect investigation acceptance runs in standalone executions.

Implementation and tests live under `packages/core/src/services/`. `analyzer.ts` orchestrates investigations, `docker-sandbox-runner.service` manages containers, `acpx-agent.service` starts analysis and screenshot description via `acpx-sessions`, and `sandbox-transport` handles transport, cancellation, and diagnostic recovery. Set `BUG_RCA_DEBIAN_MIRROR` at build time to specify a Debian mirror. [Core services](../../../packages/core/src/services/)
