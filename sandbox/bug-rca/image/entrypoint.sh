#!/usr/bin/env bash
# Verify and perform an isolated checkout of the seed bundle, run any repository setup hook, and write /workspace/.rca/setup.json.
set -euo pipefail
RCA=/workspace/.rca
mkdir -p "$RCA/evidence" "$RCA/out"
# Large tool state is per-analysis disk data, removed with the workspace volume.
# HOME remains the original bounded tmpfs; credentials and model keys are unchanged.
mkdir -p "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$TMPDIR" "$npm_config_cache" "$npm_config_store_dir"
: > "$RCA/repos.ndjson"

report() {
  jq -n --arg s "$1" --arg n "${2:-}" --slurpfile r "$RCA/repos.ndjson" \
    '{status:$s,note:$n,repos:$r}' > "$RCA/setup.json"
}
fail() { report failed "$1"; echo "setup failed: $1" >&2; exit 2; }

# Send TERM to PID 1 (tini) when the TTL expires so the container exits and unblocks host docker wait.
( sleep "${RCA_TTL_SEC:?RCA_TTL_SEC is not set}"; kill -TERM 1 ) &

IFS=',' read -ra ITEMS <<< "${RCA_REPOS:?RCA_REPOS is not set}"   # "<repoKey>:<sha>"
[ "${#ITEMS[@]}" -eq 1 ] || fail "Sandbox supports only one repository per run (RCA_REPOS=${RCA_REPOS})"

for item in "${ITEMS[@]}"; do
  repo="${item%%:*}"; sha="${item#*:}"; dir="/workspace/$repo"; bundle="/seed/$repo.bundle"
  [[ "$repo" =~ ^[A-Za-z0-9._-]+$ ]] || fail "Invalid repository key: $repo"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]]     || fail "Invalid baseSha: $sha"
  [ -f "$bundle" ]                    || fail "Seed bundle does not exist: $bundle"

  # Production helper is exercised by prepare-repo.test.mjs with real Git, outside any repository.
  /usr/local/bin/prepare-repo.sh "$bundle" "$sha" "$dir" "${RCA_SEED_SHA256:?RCA_SEED_SHA256 is not set}" \
    || fail "Seed preparation failed: check the setup log for hash, integrity, or history isolation errors"

  install=skipped; url=""; note=""
  if [ -x "/etc/rca/repos/$repo.setup.sh" ]; then
    # Repository setup script returns a single JSON line with install, devServerUrl, and note.
    out=$("/etc/rca/repos/$repo.setup.sh" "$dir" 2>> "$RCA/setup.log" \
      || echo '{"install":"failed","devServerUrl":null,"note":"See /workspace/.rca/setup.log"}')
    install=$(jq -r '.install // "failed"' <<< "$out")
    url=$(jq -r '.devServerUrl // ""' <<< "$out")
    note=$(jq -r '.note // ""' <<< "$out")
  fi
  jq -nc --arg k "$repo" --arg h "$sha" --arg i "$install" --arg u "$url" --arg n "$note" \
    '{repoKey:$k,headSha:$h,install:$i,devServerUrl:(if $u=="" then null else $u end),note:$n}' \
    >> "$RCA/repos.ndjson"
done

unset RCA_SEED_SHA256
report ready
exec sleep infinity
