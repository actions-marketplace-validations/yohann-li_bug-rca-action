#!/usr/bin/env bash
# Build the sandbox image on the specified Docker host. Sends only the Dockerfile and its build inputs.
set -euo pipefail

if (( $# != 1 )) || [[ -z "$1" ]]; then
  echo 'Usage: bash sandbox/bug-rca/image/build-remote.sh <ssh-alias> (an explicit host is required)' >&2
  exit 1
fi
host="$1"
[[ "$host" =~ ^[A-Za-z0-9._-]+$ ]] || { echo "Invalid host: $host" >&2; exit 1; }
: "${PLAYWRIGHT_MCP_VERSION:?Set PLAYWRIGHT_MCP_VERSION (pinned version)}"
: "${PLAYWRIGHT_VERSION:?Set PLAYWRIGHT_VERSION (must match the playwright version required by @playwright/mcp)}"
for v in "$PLAYWRIGHT_MCP_VERSION" "$PLAYWRIGHT_VERSION"; do
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$ ]] || { echo "Version must be pinned (not latest or a range): $v" >&2; exit 1; }
done
debian_mirror="${BUG_RCA_DEBIAN_MIRROR:-http://deb.debian.org}"
[[ "$debian_mirror" =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo 'BUG_RCA_DEBIAN_MIRROR must be an HTTP(S) mirror origin without a path' >&2; exit 1; }

here="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
for directory in acpx repos; do
  [[ -d "$here/$directory" && ! -L "$here/$directory" ]] || { echo "Build input must be a regular directory: $directory" >&2; exit 1; }
done
shopt -s nullglob
context_files=(
  Dockerfile
  acpx/package.json acpx/package-lock.json
  playwright-mcp.json
  entrypoint.sh prepare-repo.sh
)
for hook in "$here"/repos/*.setup.sh; do
  name="${hook##*/}"
  if [[ "$name" =~ ^[A-Za-z0-9._-]+\.setup\.sh$ ]]; then
    context_files+=("repos/$name")
  fi
done
for file in "${context_files[@]}"; do
  [[ -f "$here/$file" && ! -L "$here/$file" ]] || { echo "Build input must be a regular file: $file" >&2; exit 1; }
done

ssh_bin="${BUG_RCA_SSH_BIN:-ssh}"
ssh_remote() { "$ssh_bin" -T -o BatchMode=yes -o ConnectTimeout=10 -- "$host" "$@"; }

# Do not build while sandboxes are running: BuildKit does not support docker build --memory, so stagger builds to protect memory headroom.
running="$(ssh_remote docker ps --filter label=devops.bug-rca.role=sandbox --filter status=running -q </dev/null)"
if [ -n "$running" ]; then
  echo "Sandboxes are currently running on $host ($running): wait for them to finish before building" >&2
  exit 1
fi
ssh_remote sh -s <<'REMOTE'
set -eu
available_kb=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)
disk_kb=$(df -Pk /var/lib/docker | awk 'NR==2{print $4}')
[ "$available_kb" -ge 10485760 ] || { echo 'Less than 10 GiB of available memory before build: wait for resources to free up' >&2; exit 2; }
[ "$disk_kb" -ge 15728640 ] || { echo 'Less than 15 GiB of free disk space before build: inspect resources manually (no automatic cleanup)' >&2; exit 2; }
REMOTE

# Dockerfile COPY requires the repos directory, so include it even when empty.
TAR_OPTIONS= tar --no-recursion -C "$here" -cf - -- repos "${context_files[@]}" \
  | ssh_remote docker build --pull \
      --label devops.bug-rca=1 --label devops.bug-rca.role=shared \
      --file Dockerfile \
      --build-arg "ACPX_REFRESH=$(date -u +%s)-$$" \
      --build-arg "DEBIAN_MIRROR=$debian_mirror" \
      --build-arg "PLAYWRIGHT_MCP_VERSION=$PLAYWRIGHT_MCP_VERSION" \
      --build-arg "PLAYWRIGHT_VERSION=$PLAYWRIGHT_VERSION" \
      -t bug-rca-sandbox:acpx -

echo "Build complete: bug-rca-sandbox:acpx on $host (no automatic cleanup)"
