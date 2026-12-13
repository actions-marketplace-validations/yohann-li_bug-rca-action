#!/usr/bin/env bash
# Standalone so the exact container path can be regression-tested with real git.
set -euo pipefail
bundle="$1"; sha="$2"; dir="$3"; expected="$4"
fail() { echo "$1" >&2; exit 2; }
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || fail 'Invalid baseSha'
[ "$(sha256sum "$bundle" | cut -d' ' -f1)" = "$expected" ] || fail 'Seed bundle sha256 mismatch'
verify_dir=$(mktemp -d)
trap 'rm -rf -- "$verify_dir"' EXIT
git init --quiet --bare "$verify_dir" || fail 'Failed to initialize bundle verification repository'
git -C "$verify_dir" bundle verify --quiet "$bundle" > /dev/null 2>&1 || fail 'Seed bundle verification failed'
[ "$(git bundle list-heads "$bundle")" = "$sha refs/heads/rca-base" ] || fail 'Seed bundle ref does not match baseSha'
git -c core.autocrlf=false clone --quiet --no-local --no-checkout "$bundle" "$dir" || fail 'Failed to clone seed bundle'
git -C "$dir" -c core.autocrlf=false checkout --quiet --detach "$sha" || fail 'Failed to checkout baseSha'
git -C "$dir" remote remove origin
while IFS= read -r ref; do git -C "$dir" update-ref -d "$ref"; done < <(git -C "$dir" for-each-ref --format='%(refname)')
git -C "$dir" reflog expire --expire=now --all
[ "$(git -C "$dir" rev-parse HEAD)" = "$sha" ] || fail 'HEAD does not match baseSha'
[ -z "$(git -C "$dir" for-each-ref)" ] || fail 'Unexpected refs remain in isolated checkout'
[ -z "$(git -C "$dir" remote)" ] || fail 'Unexpected remotes remain in isolated checkout'
[ "$(git -C "$dir" rev-list --all | sort)" = "$(git -C "$dir" rev-list "$sha" | sort)" ] || fail 'Checkout contains commits outside baseSha history'
[ -z "$(git -C "$dir" status --porcelain)" ] || fail 'Working tree is not clean after checkout'
[ -z "$(git -C "$dir" fsck --unreachable --no-reflogs 2>/dev/null)" ] || fail 'Checkout contains unreachable objects'
