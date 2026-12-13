# @bug-rca/core

A Node.js 24 library for investigating bug reports against fixed Git commits. Pass a bug snapshot, a repository revision, and an execution policy. The library runs the investigation and writes the report, evidence, and ACP session records to a local archive.

## Install

With Node.js 24 on `PATH`, run these commands from the source repository root. Packing the workspace builds the library and ACP runtime assets.

```sh
npm ci
npm pack --workspace @bug-rca/core
```

In your calling project, install the resulting tarball. The command below assumes you copied it into the project directory. Use the filename printed by `npm pack`.

```sh
npm install ./bug-rca-core-0.1.0.tgz
```

## Run an investigation

Save this as `investigate.mjs`. Replace the sample Git URL, branch, full commit SHA, and bug details. For a trusted checkout, install and authenticate your chosen acpx agent first.

```js
import { createAnalyzer } from '@bug-rca/core'

const analyzer = createAnalyzer({
  archiveRoot: './rca-workspaces/runtime',
  config: {
    BUG_RCA_RUNTIME_BACKEND: 'local-process',
    BUG_RCA_AGENT: process.env.BUG_RCA_AGENT,
  },
})

const run = await analyzer.analyze({
  bugSnapshot: {
    bugId: 'issue-17',
    serialNumber: 'BUG-17',
    subject: 'The list shows stale data after saving',
    descriptionText: 'Edit and save a record, then return to the list and check the displayed value.',
  },
  repository: {
    repoKey: 'sample-app',
    gitUrl: 'https://example.invalid/team/sample-app.git',
    branch: 'main',
    baseSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  },
  executionPolicy: {
    enforcement: 'recorded',
    maxCheckMs: 30_000,
    constraints: [],
  },
})

console.log(run.id, run.status, run.result?.reportText)
```

```sh
node investigate.mjs
```

Set `constraints` explicitly for your investigation. An empty list adds no restrictions on network access or dependency changes. For an offline evaluation, declare the applicable restrictions in the execution policy.

## Runtime and provider setup

- The default Docker mode is `ssh`. It requires local Git and SSH and a Docker host set in `BUG_RCA_DOCKER_HOST`. Local mode uses the local Docker CLI. Both modes expect the `bug-rca-sandbox:acpx` image. See `sandbox/bug-rca/image/README.md` in the source repository for build instructions. Each run ships the library’s current runner with the Git bundle under the read-only `/seed/.rca-runner/` path.
- Set `BUG_RCA_AGENT` explicitly for every run, including custom commands. Local runs use the host user’s privileges. Every agent and custom command receives an isolated home directory. Configure acpx or the agent to authenticate independently of the host login. Use Docker when native commands require OS-level isolation. Model selection defaults to the agent. Optional ACP overrides are `BUG_RCA_MODEL` and `BUG_RCA_SCREENSHOT_MODEL`. The package and base image supply acpx. Install the selected agent and provide authentication in the execution environment. See the [GitHub Action](../../github-action/README.md).
- For an independently configured ACP adapter, supply `BUG_RCA_AGENT` and `BUG_RCA_ACP_AGENT_COMMAND` as an executable and arguments encoded in a JSON array. Keep credentials out of command arguments.
- The sandbox defaults to 8 GiB of memory and 4 CPUs. Override those limits with `BUG_RCA_SANDBOX_MEMORY` and `BUG_RCA_SANDBOX_CPUS`. The startup checks default to 10 GiB of free disk space (`BUG_RCA_MIN_FREE_GB`) and 5 GiB of available memory.

Callers can inject a sandbox and agent implementation by supplying a `runtime` that implements `AnalysisRuntime<Client>`. Screenshots and sandbox evidence use `Uint8Array`. To cancel, call `analyze(input, { signal })` with an abort signal.

## Read the results

The run archive is stored under `archiveRoot/<run.id>/`. Use `@bug-rca/core/archive` to validate and read the run state and bug snapshot. For confirmed code defects, the sandbox records a failing assertion at the pinned revision, applies a fix, and reruns the check under the same conditions when the execution policy permits those steps.

New ACP investigations publish session metadata under `archiveRoot/replay/`. Open that directory with the latest stable upstream acpx Replay Viewer.

## License

@bug-rca/core is licensed under the [PolyForm Internal Use License 1.0.0](LICENSE). The license permits internal business use. Redistribution or use to provide a hosted service to third parties requires separate permission.
