const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const {
  assertFixedTracked,
  projectDefinition,
  runProject,
} = require('./ci-project.cjs');
const {
  validateWorkflowReproduction,
  workflowMismatch,
} = require('./ci-reproduction.cjs');

async function runCi({
  cwd,
  env,
  commit,
  signal,
  binding,
  skipReason,
  runtimeSetupFailed,
}) {
  const incomplete = (status, reason) => ({ status, reason });
  if (binding && !binding.issue)
    throw Error(
      'A positive GitHub Issue number is required for a reproduction receipt.',
    );
  if (signal?.aborted)
    return incomplete(
      'not_executed',
      'The workflow stopped before project preparation.',
    );
  assertFixedTracked(cwd, env, commit);
  if (runtimeSetupFailed)
    return incomplete(
      'preparation_failed',
      'The project interpreter setup step failed.',
    );
  if (binding && skipReason) return incomplete('not_executed', skipReason);
  let definition;
  try {
    definition = projectDefinition(cwd, env);
    const { executable, file, args } = definition.prepare;
    const prepare = await runProject(executable, [file, ...args], {
      cwd,
      env,
      timeoutMs: 120000,
      signal,
    });
    if (prepare.exitCode !== 0 || prepare.stopped)
      return incomplete(
        'preparation_failed',
        'The project preparation command failed.',
      );
    assertFixedTracked(cwd, env, commit);
    definition = projectDefinition(cwd, env);
  } catch {
    return incomplete(
      'preparation_failed',
      'Project preparation or its fixed command configuration is unavailable.',
    );
  }
  if (signal?.aborted)
    return incomplete(
      'not_executed',
      'The workflow stopped before the test command.',
    );
  const { executable, file, args } = definition.test;
  const result = await runProject(executable, [file, ...args], {
    cwd,
    env,
    timeoutMs: 120000,
    signal,
  });
  if (result.stopped || !Number.isInteger(result.exitCode))
    return incomplete('execution_failed', 'The project test did not complete.');
  try {
    assertFixedTracked(cwd, env, commit);
    projectDefinition(cwd, env);
    const output = JSON.parse(result.stdout);
    if (
      !output ||
      Object.keys(output).sort().join(',') !== 'actual,expected,input'
    )
      throw Error('Unexpected observation fields.');
    const observation = {
      status: 'observed',
      ...output,
      exitCode: result.exitCode,
    };
    validateWorkflowReproduction({
      version: 2,
      repo: 'local/ci',
      issue: 1,
      runId: '1',
      attempt: '1',
      ...binding,
      commit,
      ...observation,
    });
    return observation;
  } catch {
    return {
      ...incomplete(
        'execution_failed',
        'The test finished without a valid expected/actual observation at the fixed commit.',
      ),
      exitCode: result.exitCode,
    };
  }
}

async function runProjectCi() {
  const { values } = parseArgs({
    options: {
      receipt: { type: 'boolean' },
    },
  });
  if (!process.versions.node.startsWith('24.'))
    throw Error('The RCA CI host requires Node.js 24.');
  const inherited = process.env;
  const cwd = fs.realpathSync(inherited.GITHUB_WORKSPACE || process.cwd());
  const env = {
    PATH: inherited.RCA_PROJECT_PATH || inherited.PATH,
    HOME: inherited.HOME,
    USERPROFILE: inherited.USERPROFILE,
    TMPDIR: inherited.RUNNER_TEMP,
    TEMP: inherited.RUNNER_TEMP,
    TMP: inherited.RUNNER_TEMP,
    SystemRoot: inherited.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
  const commit = inherited.GITHUB_SHA;
  const binding = values.receipt
    ? {
        repo: inherited.GITHUB_REPOSITORY,
        issue: Number(inherited.RCA_ISSUE_NUMBER),
        commit,
        runId: inherited.GITHUB_RUN_ID,
        attempt: inherited.GITHUB_RUN_ATTEMPT,
      }
    : undefined;
  if (binding)
    validateWorkflowReproduction({
      version: 2,
      ...binding,
      status: 'not_executed',
      reason: 'Pending preparation.',
    });
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  process.once('SIGINT', () => controller.abort());
  const result = await runCi({
    cwd,
    env,
    commit,
    signal: controller.signal,
    binding,
    skipReason: inherited.RCA_PROJECT_SKIP_REASON,
    runtimeSetupFailed: inherited.RCA_PROJECT_SETUP_FAILED === 'true',
  });
  if (binding) {
    const receipt = validateWorkflowReproduction({
      version: 2,
      ...binding,
      ...result,
    });
    const file = path.join(
      fs.realpathSync(inherited.RUNNER_TEMP),
      `bug-rca-reproduction-${binding.runId}-${binding.attempt}.json`,
    );
    fs.writeFileSync(file, JSON.stringify(receipt), {
      mode: 0o600,
      flag: 'wx',
    });
    fs.appendFileSync(inherited.GITHUB_OUTPUT, `receipt=${file}\n`);
  } else if (
    result.status !== 'observed' ||
    result.exitCode !== 0 ||
    workflowMismatch(result)
  ) {
    process.exitCode = 1;
  }
  console.log(
    result.status === 'observed'
      ? workflowMismatch(result)
        ? 'Project CI observed a difference.'
        : 'Project CI observed the expected behavior.'
      : result.reason,
  );
}

if (require.main === module)
  runProjectCi().catch((error) => {
    console.error('Project CI failed: ' + error.message);
    process.exitCode = 1;
  });
module.exports = { runCi, runProjectCi };
