#!/usr/bin/env bash
set -euo pipefail

workspace="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
npm --prefix "$workspace" ci --no-audit --no-fund
npm --prefix "$workspace" run build --workspace @bug-rca/core
