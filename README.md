# Bug RCA (Evidence-Gated)

Post `/rca` on a GitHub Issue to investigate a pinned commit in Docker. Bug RCA runs your selected agent through acpx, verifies evidence and posts a concise reply with source links.

## Upgrading from v2

Replace your old workflow with the [v3 workflow](github-action/examples/quickstart.yml). The root Action now posts the reply, so remove the separate publish step. Give the job `contents: read` and `issues: write`. Remove provider inputs and managed subscription steps. Authentication belongs to the execution environment. Each invocation uses a fresh agent home. Existing credentials are not migrated or revoked.

## Quickstart

Use a trusted private GitHub.com repository with Issues enabled and a GitHub-hosted Linux runner. Set repository variables `RCA_AGENT` and `RCA_IMAGE`. The image must extend the [sandbox image](sandbox/bug-rca/image/README.md) and supply the selected agent, its adapter, and access to runtime authentication. The base image alone cannot run an investigation.

For a reproducible installation, replace the version tag with its full commit SHA. Make the image available to the runner before the investigation step.

```yaml
name: Bug RCA
on:
  issue_comment:
    types: [created]
permissions:
  contents: read
  issues: write
jobs:
  rca:
    if: >-
      github.event.repository.private && !github.event.repository.fork &&
      !github.event.issue.pull_request && github.event.issue.state == 'open' &&
      github.event.comment.body == '/rca' && github.run_attempt == '1' &&
      contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association)
    runs-on: ubuntu-latest
    timeout-minutes: 35
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683
        with:
          ref: ${{ github.sha }}
          fetch-depth: 0
          persist-credentials: false
      - run: git branch --force -- "$GITHUB_REF_NAME" "$GITHUB_SHA"
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
        with:
          node-version: '24'
      - uses: yohann-li/bug-rca-action@v3.0.0
        id: investigation
        with:
          agent: ${{ vars.RCA_AGENT }}
          sandbox-image: ${{ vars.RCA_IMAGE }}
      - run: test "$STATUS" = success || test "$STATUS" = skipped
        env:
          STATUS: ${{ steps.investigation.outputs.status }}
```

An optional `agent-command` accepts a JSON argument array such as `["/opt/agent/bin/adapter", "--stdio"]`. Keep credentials out of arguments, image layers, and repository files. For example, a preconfigured adapter can use a workload identity supported by its execution environment. The Action uses the GitHub token only for repository and Issue operations. It does not transfer a personal login, refresh credentials, or manage credential storage. Existing workflows must supply the new inputs and arrange authentication independently.

## Run an investigation

A human with current write or admin access can post exactly `/rca` on an open Issue. The Action checks the event, actor, repository, default branch, full checkout, and permissions. It adds an eyes reaction to claim the comment. A pre-existing reaction by the same bot skips that request. Post a new comment to retry.

The Action returns the run status, archive and replay paths, and posts a compact Issue reply with verified evidence. The optional `reproduction-receipt` input accepts a trusted workflow receipt in `RUNNER_TEMP` bound to the same Issue, commit and run attempt. Keep private diagnostics and evidence out of public artifacts. See [Action inputs and outputs](action.yml).

## License

[PolyForm Internal Use License 1.0.0](LICENSE)
