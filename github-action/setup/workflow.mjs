export const workflowFile = '.github/workflows/bug-rca-subscription.yml';
export function renderWorkflow({
  releaseId,
  field,
  sourceBundle,
}) {
  const bundleRoot = '.bug-rca-acceptance';
  const download = sourceBundle
    ? `      - name: Restore the pinned private acceptance source
        env:
          GH_TOKEN: \${{ github.token }}
          RCA_SOURCE_ASSET: '${sourceBundle.id}'
          RCA_SOURCE_SHA: '${sourceBundle.sha}'
        run: |
          archive="$RUNNER_TEMP/bug-rca-source.tgz"
          gh api --hostname github.com "repos/$GITHUB_REPOSITORY/releases/assets/$RCA_SOURCE_ASSET" -H 'Accept: application/octet-stream' > "$archive"
          printf '%s  %s\\n' "$RCA_SOURCE_SHA" "$archive" | sha256sum --check
          mkdir -m 700 ${bundleRoot}
          tar -xzf "$archive" -C ${bundleRoot}
`
    : '';
  const build = `      - name: Build the private acceptance sandbox
${sourceBundle ? `        working-directory: ${bundleRoot}\n` : ''}        run: |
          docker build \\
            --build-arg "ACPX_REFRESH=$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" \\
            --build-arg PLAYWRIGHT_MCP_VERSION=0.0.83 \\
            --build-arg PLAYWRIGHT_VERSION=1.64.0-alpha-1790635538000 \\
            --build-arg RCA_INSTALL_CHROMIUM=0 \\
            --tag bug-rca-subscription:local sandbox/bug-rca/image
`;
  return `# Managed by the Bug RCA Codex subscription setup wizard.
name: Bug RCA Codex subscription
run-name: Bug RCA issue \${{ github.event.issue.number }} selection \${{ github.event.issue_field_value.id }}

on:
  issues:
    types: [field_added]

permissions:
  contents: write
  issues: write

jobs:
  rca:
    if: >-
      github.event.repository.private && !github.event.repository.fork &&
      !github.event.issue.pull_request && github.event.sender.type == 'User' &&
      github.event.issue_field.id == ${field.id} && github.event.issue_field_value.value_id == ${field.optionId}
    runs-on: ubuntu-latest
    timeout-minutes: 35
    env:
      BUG_RCA_SANDBOX_CPUS: '2'
      BUG_RCA_SANDBOX_MEMORY: '6g'
      BUG_RCA_MIN_FREE_GB: '5'
    concurrency:
      group: bug-rca-codex-\${{ github.event.sender.id }}
      queue: max
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          ref: \${{ github.sha }}
          fetch-depth: 0
          persist-credentials: false
      - name: Pin the investigation branch to the event commit
        run: git branch --force -- "$GITHUB_REF_NAME" "$GITHUB_SHA"
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: '24'
      - name: Allow user namespaces for the Codex analysis container
        run: |
          restriction=/proc/sys/kernel/apparmor_restrict_unprivileged_userns
          if [[ -r "$restriction" && "$(cat "$restriction")" == 1 ]]; then
            profile="$RUNNER_TEMP/bug-rca-codex.apparmor"
            cat > "$profile" <<'PROFILE'
          abi <abi/4.0>,
          include <tunables/global>
          profile bug-rca-codex flags=(unconfined) {
            userns,
          }
          PROFILE
            sudo apparmor_parser -r "$profile"
            echo 'BUG_RCA_CODEX_APPARMOR_PROFILE=bug-rca-codex' >> "$GITHUB_ENV"
          fi
${download}${build}      - name: Investigate from the selecting user's Codex subscription
        id: rca
        uses: ${sourceBundle ? `./${bundleRoot}` : './'}
        with:
          auth-mode: codex-subscription
          agent: codex
          sandbox-image: 'bug-rca-subscription:local'
          subscription-release: '${releaseId}'
          subscription-field-id: '${field.id}'
          subscription-option-id: '${field.optionId}'
          subscription-key: \${{ secrets[format('BUG_RCA_CODEX_KEY_{0}', github.event.sender.id)] }}
          post-comment: 'true'
          upload-artifacts: 'false'
      - name: Record the subscription result
        env:
          RCA_STATUS: \${{ steps.rca.outputs.status }}
          RCA_REFRESHED: \${{ steps.rca.outputs.credential-refreshed }}
        run: |
          printf 'Investigation status: %s\\nCodex refresh saved: %s\\n' "$RCA_STATUS" "$RCA_REFRESHED" >> "$GITHUB_STEP_SUMMARY"
          test "$RCA_STATUS" = success || test "$RCA_STATUS" = skipped
`;
}
