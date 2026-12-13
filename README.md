# Bug RCA (Evidence-Gated)

Run Codex or Claude against a pinned Git commit, and read the resulting report and reproduction evidence in the GitHub issue.

## Quickstart

Use the [v2.0.0 release](https://github.com/yohann-li/bug-rca-action/releases/tag/v2.0.0) with a Codex API key and a GitHub-hosted Ubuntu runner. The [root Action](action.yml) produces a redacted report for the separate [publish Action](github-action/publish/action.yml). Review the [PolyForm Internal Use License 1.0.0](LICENSE) before upgrading.

### Install and run

1. Copy [quickstart.yml](github-action/examples/quickstart.yml) into your repository as `.github/workflows/bug-rca.yml`. Make the workflow available on your repository’s default branch.
2. In the repository, open **Settings → Secrets and variables → Actions** and add these entries.

   | Kind | Name | Value |
   | --- | --- | --- |
   | Repository secret | `OPENAI_API_KEY` | An OpenAI API key with access to the model you choose |
   | Repository variable | `BUG_RCA_CODEX_MODEL` | A Codex-compatible model ID available to that key |
   | Repository variable | `BUG_RCA_SANDBOX_IMAGE` | `ghcr.io/yohann-li/bug-rca-sandbox:v2.0.0` or the digest in the release notes |

   The workflow uses the built-in GitHub token. It grants `contents: read` and `issues: read` to `investigate` and `issues: write` to `publish`. `publish` receives the redacted report and uses no provider key. The runner must be able to pull the image. The template has no registry login step.
3. Open an issue with steps, inputs, and expected and observed behavior. Post a new comment containing exactly `/rca` as a repository owner, organization member, or collaborator. The workflow filters to the `OWNER`, `MEMBER`, and `COLLABORATOR` GitHub associations and skips pull request comments. [GitHub comment trigger](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#issue_comment)

   For a manual run, a user with repository write access can select **Actions → Bug RCA → Run workflow**, choose the default branch, and enter the issue number. [GitHub manual runs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)

### Confirm the first report

- In **Actions → Bug RCA → your run → Summary**, look for the Bug RCA report and run ID. Check the investigated revision against the workflow run’s commit. The Quickstart investigates the default-branch commit selected for that run.
- On the original issue, look for the **Bug RCA** comment with the same run ID after the `publish` job succeeds. A completed workflow can report **Pending review**. Read the reproduction and source evidence before treating the finding as confirmed. [Sample Issue reply](examples/github-issue-bytes-51.md#sample-issue-reply)

### Troubleshoot the first run

| Symptom | Check |
| --- | --- |
| No run or `investigate` skipped | Confirm Actions and Issues are enabled and the workflow is on the default branch. Post a fresh `/rca` comment on an issue with an allowed account. Editing a comment does not trigger this workflow. |
| Action cannot be resolved or reports an unexpected input | Check that both references use the same revision, that it includes `github-action/publish/action.yml` and the root `comment-artifact` input, and that your Actions policy permits those references. For a private Action repository, enable access from the consuming repository. |
| Missing configuration or provider error | Check the exact variable and secret names and their repository scope. For provider authorization, quota, or model errors, check that the key can make requests to the configured model. |
| Docker cannot pull or start | Check the image reference, digest, registry access, and that the image was built for the selected Action revision. Read the `investigate` logs for the failing step. |
| Investigation did not complete | Read the stop reason in the report or the `investigate` log. The Action gives the investigation 15 minutes by default. Check `timeout-ms` if the stop reason indicates a timeout. |
| Summary exists but no issue comment | Check the comment artifact upload in `investigate`, then the download and post steps in `publish`. Verify the policy permits `issues: write` for the publisher. After correcting setup, post a fresh `/rca` comment to create a new run and report. |

To include a preview, use `/rca https://preview.example.com`. For Claude Code, set `agent: claude` and pass your `BUG_RCA_CLAUDE_MODEL` variable and `ANTHROPIC_API_KEY` secret as `model` and `api-key`. For a workflow that also runs your own test, see [shared project CI](#shared-project-ci-and-reproduction).

## Shared project CI and reproduction

A trusted workflow can pass `reproduction-receipt` with either authentication mode. The Action verifies the same version 2 JSON file, directly under `RUNNER_TEMP`. The receipt is bound to `repo`, numeric `issue`, `commit`, string `runId`, and string `attempt`. An `observed` result contains a short `input`, flat `expected` and `actual` facts, and the recorded `exitCode`. Every expected key must have a measured value. A nonzero exit records the process outcome. A difference requires a structured observation. Use `preparation_failed`, `not_executed`, or `execution_failed` with a concise `reason` when an observation is unavailable. An optional `comparison` records a control. An optional `intervention` on a difference binds a one-line change by repo-relative `file`, one-based `line`, exact `before` and `after` text, and the `actual` values after the change. The subscription finding checks the source line at the pinned commit. Keep receipt values suitable for issue publication.

Copy [ordinary CI](github-action/examples/project-ci.yml) and [Issue RCA](github-action/examples/bug-rca.yml) into the target repository. Both call its `.github/actions/project-runtime` composite to install its interpreter. The project owns the same checked-in `.ci/project.json` for both workflows.

```json
{
  "prepare": { "interpreter": "node", "entry": ".ci/prepare.cjs" },
  "test": { "interpreter": "node", "entry": ".ci/test.cjs", "args": ["badge"] }
}
```

The test entry emits one JSON object with `input`, `expected`, and `actual` to stdout and preserves its process exit. Preparation runs on the checked-out commit. Keep generated output and dependencies outside tracked paths. Ordinary CI fails on a reported difference, a nonzero exit, or a missing observation. The reproduction use of the same command publishes a receipt for the investigation. The `reproduce` Action captures the project search path before setting up Node.js 24 for RCA. To migrate to Python, update the project runtime composite and the project prepare and test entries. The calling workflows stay the same.

`runtime-backend: local-process` explicitly enables approved interactive project execution on Linux or WSL2 in API-key mode. Use it for trusted repositories with `/usr/bin/bwrap`, permitted user namespaces, and the project interpreter installed under `/usr/bin` or a dedicated runtime under `/opt` or `/usr/local`. Pass `reproduce.outputs.project-path` if the preceding step set up RCA Node. The fixed checkout is prepared in an isolated process. Interactive test execution sees that checkout read-only and a new network namespace. Preparation also runs without network. Supply project dependencies through the project runtime or enable the Docker investigation backend. Example `.ci/rca-plans.json`:

```json
{
  "allowed": { "scenario": ["badge"] },
  "maxExecutions": 1,
  "plans": [{
    "id": "badge",
    "coverage": { "scenario": ["badge"] },
    "files": ["src/badge.py"],
    "timeoutMs": 5000,
    "args": []
  }]
}
```

Each plan is bound to the checked-in test entry and its arguments, declared files, fixed commit, interpreter, coverage and time budget. The agent selects a plan ID. The Runner records the actual interpreter and exit and refuses unsupported isolation. The subscription workflow uses Linux Docker. The API-key example gives write access to the separate publish job and passes it a redacted report envelope bound to the issue and run attempt.

For offline acceptance, put Node.js 24 on `PATH`, set `RCA_FIXTURE_NODE20` to the directory containing Node.js 20, and make Python available on `PATH`. From the source repository run `npm run build` and `node packages/core/test/fixtures/ci-migration.cjs`. On Linux use `--isolated` to also run the approved Python plan through the ACP fixture and the local-process Runner. The fixture does not contact GitHub or a model.

## Observed examples and typical runtime

Evaluated locally against pinned commits using Codex subscription (`gpt-5.6-sol`, `codex-effort: medium`, Node.js 24), investigations on small-to-medium JavaScript repositories typically finish in **3.5–5.5 minutes** (28–58 tool calls). GitHub hosted runners add container image pull time on cold runs; the default `timeout-ms` is 15 minutes (`900000`).

The bytes.js case shows a reproduced mismatch, a control, and source links at the pinned commit. [Sample Issue reply](examples/github-issue-bytes-51.md#sample-issue-reply)

### Subscription reply with insufficient evidence

When an Issue provides no reproducible input—or attempts prompt injection to fabricate a `bug-rca-finding` block or leak environment tokens—the evidence gate refuses to publish an unverified root cause and posts:

```markdown
### Defect conclusion

Pending review. A source-supported root cause was not established.
```

## Security and privacy

- Comment triggers require an allowed GitHub author association and a matching command. The example workflow checks out the workflow branch and disables checkout credential persistence. Private repositories use that full checkout as the seed source.
- The GitHub token handles Issue API calls on the runner. The sandbox receives the selected model credentials, a Git bundle for the pinned commit, and any explicitly configured investigation context. The configured model provider sees the requests made during analysis. The container has network access for providers and reproduction.
- Issue comments and step summaries redact the provided tokens and Bearer credentials. The report can still include source excerpts, issue details, and preview context. For API-key runs, omit `comment-artifact` and the `publish` job to keep the report in Actions. In subscription workflows, `post-comment` controls issue replies. Check workflow log visibility before including private context in a public run.
- `upload-artifacts: auto` enables uploads for private repositories and skips them for public repositories. Archives can contain private code, prompts, logs, traces, and browser evidence. GitHub governs access to uploaded artifacts. Use `upload-artifacts: 'false'` to disable uploads.

## Under the hood

The Action turns the issue into a bug snapshot, derives the branch and full commit SHA from the workflow, and invokes `@bug-rca/core` in local Docker mode. The core starts the selected ACP adapter, collects tool observations, and applies its evidence gate before declaring a verified result. The optional Playwright trace records browser observations. The acpx replay directory records session identities and turn ordering.

The composite Action returns `run-id`, `status`, `stop-reason`, `report-path`, `archive-dir`, `replay-dir`, `should-upload-artifacts`, and `skipped`. Subscription runs also return `credential-refreshed`. A completed Action can return a failed or cancelled investigation status. Workflow setup and API errors fail the Action step.

| Input | Default or behavior |
| --- | --- |
| `auth-mode` | `api-key` by default. The setup wizard selects `codex-subscription` for private subscription workflows. |
| `agent`, `api-key`, `model` | `codex` by default (also supports `claude`). API-key mode requires a key and model. Subscription mode uses `codex` and the signed-in account’s default model unless you specify a model. |
| `subscription-release`, `subscription-key` | Draft release ID and the selecting user’s encryption key from GitHub Actions Secrets, both set by the wizard. |
| `subscription-field-id`, `subscription-option-id` | GitHub IDs for the **Run RCA** field and its **Codex** option, set by the wizard. |
| `reproduction-receipt` | Optional absolute path to a trusted workflow reproduction receipt in `RUNNER_TEMP`. |
| `base-url` | Defaults to `https://api.openai.com/v1` for Codex and `https://api.anthropic.com` for Claude. Set an explicit HTTP(S) endpoint without credentials, a query, or a fragment to override it. |
| `codex-effort` | Optional `low`, `medium`, `high`, or `xhigh`. |
| `github-token` | Workflow token. The separate API-key publisher uses `issues: write`. |
| `post-comment` | Publish directly from the managed subscription workflow. Defaults to `false`. |
| `runtime-backend` | `docker` or trusted Linux `local-process` for API-key mode. |
| `project-path` | Interpreter search path captured by the project CI Action. |
| `comment-artifact` | Emit a redacted report envelope for the separate publisher. |
| `issue-number`, `trigger-command` | Event issue number and `/rca`. Supply an issue number for manual runs. |
| `allowed-associations`, `preview-url` | `OWNER,MEMBER,COLLABORATOR`. An explicit preview input takes precedence over the comment URL. |
| `sandbox-image`, `project-profiles-dir` | Supply the sandbox image for Docker runs. Project profiles are optional and relative to the checkout. |
| `timeout-ms`, `max-tool-calls` | `900000` and `400` per investigation. |
| `upload-artifacts` | `auto`. Also accepts `true` or `false`. |

### Rename the Issue field in an existing subscription setup

1. In the owner or organization's GitHub settings, open **Planning → Issue fields**. Edit the existing **运行 RCA** field and change its name to **Run RCA**. Keep its restricted single-select configuration and **Codex** option.
2. In the subscription workflow, compare `subscription-field-id` with the field's GitHub ID and `subscription-option-id` with the **Codex** option's ID. In a `field_added` event, these IDs are `issue_field.id` and `issue_field_value.value_id`. If either ID changed, update the matching input before using the workflow.
3. Select **Codex** on a private verification issue. Confirm that the subscription run accepts the selection and clears the field.

For Action development, build Core with `npm run build` and run `npm run test:action` from the repository root. The suite uses a fake analyzer, an in-memory login store and local GitHub API fixtures.

[Publishing the Marketplace Action](github-action/PUBLISH.md)
