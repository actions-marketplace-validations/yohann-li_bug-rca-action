# Publish Bug RCA

Publish a clean source snapshot in a new GitHub repository. Include the [PolyForm Internal Use License 1.0.0](../LICENSE), the Core workspace, the root Action, its helpers, the sandbox image context, and the examples needed to run and verify the project. Review the files in that snapshot, including third-party fixtures and their notices, before creating its public Git history.

Summarize third-party issues in case files and link to their sources. Keep raw run archives and historical evidence indexes in private storage.

## Verify the source snapshot

Use Node.js 24. Install from the committed lockfile, build Core, and run the repository verification suite.

```sh
npm ci
npm run verify
npm pack --workspace @bug-rca/core
```

Check the Core tarball for its license, README, compiled library, and ACP runtime files. Test its imports in a separate project. The source project checks the tarball before publication.

## Publish the image and tag the Action

1. In the release repository, run **Publish Bug RCA sandbox image** and make the GHCR package public. Record the published image digest. The workflow builds from `sandbox/bug-rca/image`.
2. Tag the verified source revision and publish a GitHub release. The root `action.yml` runs directly from that revision. It builds Core using the lockfile in the same checkout. The helper Actions share that checkout under `github-action/reproduce` and `github-action/publish`. Record the matching image reference by digest in the release notes.
3. In a fresh consumer repository, update both Action references in the [minimal workflow](examples/quickstart.yml) with the release tag and configure `BUG_RCA_SANDBOX_IMAGE` with the recorded image reference. Follow the [Action Quickstart](README.md#quickstart) to run an authorized investigation and check the issue comment and workflow summary. Verify that an unauthorized comment is skipped.
4. After the smoke run, update any major tag you maintain and list the verified release on GitHub Marketplace if desired.

## Private Codex subscription acceptance

Use a dedicated trusted private repository. The wizard accepts a workspace checkout on that repository's default branch or a pinned source bundle. Start it from the Bug RCA source root with Node.js 24 and authenticated GitHub and Codex CLIs.

```sh
node github-action/setup/install.mjs --repo OWNER/PRIVATE-TEST-REPO --source-checkout --verify-issue ISSUE_NUMBER --verify-refresh
```

Use `--source-bundle FILE` in place of `--source-checkout` to supply a gzip archive with the workspace files, root Action, and sandbox image context at its root. The wizard records the bundle's SHA-256 in the workflow. It installs the private Issue field and connects the selecting user's Codex login to encrypted draft-release storage.

For an existing subscription workflow, [rename the Issue field and check both IDs](README.md#rename-the-issue-field-in-an-existing-subscription-setup) before running this verification.

Select **Codex** under **Run RCA** twice on the test Issue. Confirm that each selection produces one reply, the field clears, and the second run can reuse the saved login. Additional users run `node github-action/setup/install.mjs --repo OWNER/PRIVATE-TEST-REPO --connect`.
