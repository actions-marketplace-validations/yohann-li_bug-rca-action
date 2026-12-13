import { appendFile, mkdtemp, readdir, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGitHubApi } from './github-api.mjs';
import {
  authorizeComment,
  buildAnalysis,
  input,
  parseGitHubEvent,
} from './github-event.mjs';
import { formatComment, redact } from './comment-formatter.mjs';
import { issueFinding, verifyWorkflowIntervention } from './issue-finding.mjs';

export function loadCore() {
  return import('../../packages/core/dist/index.js');
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function writeOutputs(env, values) {
  if (!env.GITHUB_OUTPUT) return;
  const lines = Object.entries(values).map(([name, value]) => {
    if (/[\r\n]/.test(String(value)))
      throw new Error(`Invalid multiline output: ${name}.`);
    return `${name}=${value}\n`;
  });
  await appendFile(env.GITHUB_OUTPUT, lines.join(''));
}

async function reportStartupFailure(archive, runId) {
  const directory = path.join(archive, 'logs', 'bug-rca', runId);
  const traces = await readdir(directory).catch(() => []);
  for (const id of traces.filter((value) => /^[a-f0-9]{32}$/.test(value))) {
    const journal = await readFile(
      path.join(directory, id, 'trace.jsonl'),
      'utf8',
    ).catch(() => '');
    for (const line of journal.split('\n').filter(Boolean)) {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        event.event === 'sandbox.start.failed' &&
        /^[a-z.]+(?:-[a-z]+)*$/i.test(event.operation) &&
        /^[a-z_]+(?:-[a-z]+)*$/i.test(event.kind)
      ) {
        console.log(
          `Bug RCA sandbox startup · ${event.operation} · ${event.kind}`,
        );
      }
    }
  }
}

export async function main(env = process.env, dependencies = {}) {
  const secrets = [input(env, 'github-token'), env.GITHUB_TOKEN];
  const event = await parseGitHubEvent(env);
  async function skip(reason) {
    await writeOutputs(env, {
      skipped: true,
      status: 'skipped',
    });
    console.log('Bug RCA skipped. ' + reason);
    return { skipped: true, reason };
  }
  if (event.skipped) return skip(event.reason);

  const api = createGitHubApi({
    baseUrl: env.GITHUB_API_URL || undefined,
    token: secrets[0] || secrets[1],
    repo: event.repo,
    fetchImpl: dependencies.fetchImpl,
  });
  await authorizeComment(event, env, api);
  const issue = event.issue?.title
    ? event.issue
    : await api.getIssue(event.issueNumber);
  if (issue.number !== event.issueNumber || issue.pull_request)
    throw new Error('The requested number must identify a repository issue.');
  const { config, analysisInput } = buildAnalysis(event, issue, env);
  const receiptPath = input(env, 'reproduction-receipt');
  const core = dependencies.core ?? (await loadCore());
  const receiptCore =
    receiptPath && !core.readWorkflowReproduction ? await loadCore() : core;
  const workflowReproduction = receiptPath
    ? await receiptCore.readWorkflowReproduction(receiptPath, env.RUNNER_TEMP, {
        repo: event.repo,
        issue: event.issueNumber,
        commit: env.GITHUB_SHA,
        runId: env.GITHUB_RUN_ID,
        attempt: env.GITHUB_RUN_ATTEMPT,
      })
    : undefined;
  if (workflowReproduction) {
    verifyWorkflowIntervention(
      workflowReproduction,
      analysisInput.repository,
      env.GITHUB_WORKSPACE || '.',
    );
    analysisInput.workflowReproduction = workflowReproduction;
  }
  if (!(await api.claimComment(event.issueNumber, event.commentId)))
    return skip('This comment has already been handled.');
  const { createAnalyzer } = core;
  if (typeof createAnalyzer !== 'function')
    throw new Error('The core package must export createAnalyzer.');

  const archiveRoot = await mkdtemp(
    path.join(env.RUNNER_TEMP || tmpdir(), 'bug-rca-'),
  );
  let run;
  try {
    run = await createAnalyzer({ archiveRoot, config }).analyze(analysisInput);
  } catch {
    throw new Error(
      'The ACP investigation failed. Check the sandbox image and agent configuration.',
    );
  }
  await authorizeComment(event, env, api);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(run.id))
    throw new Error('The analyzer returned an invalid run ID.');
  const archive = path.join(archiveRoot, run.id);
  if (run.status === 'failed') await reportStartupFailure(archive, run.id);
  const replay = path.join(archiveRoot, 'replay');
  const reportFile = path.join(archive, 'evidence', 'report.md');
  const [archiveReady, replayReady, reportReady] = await Promise.all(
    [archive, replay, reportFile].map(exists),
  );
  const outputs = {
    'run-id': run.id,
    status: run.status,
    'stop-reason': run.stopReason ?? '',
    'report-path': reportReady ? reportFile : '',
    'archive-dir': archiveReady ? archive : '',
    'replay-dir': replayReady ? replay : '',
    skipped: false,
  };
  const report = reportReady
    ? await readFile(reportFile, 'utf8')
    : run.result?.reportText;
  const comment = formatComment({
    repo: event.repo,
    env,
    run,
    finding: issueFinding(
      report,
      analysisInput.repository,
      env.GITHUB_WORKSPACE || '.',
      workflowReproduction,
      path.dirname(reportFile),
    ),
    secrets,
  });
  await writeOutputs(env, outputs);
  if (env.GITHUB_STEP_SUMMARY)
    await appendFile(env.GITHUB_STEP_SUMMARY, comment + '\n');
  await api.postComment(event.issueNumber, comment);
  return outputs;
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    const secrets = [
      input(process.env, 'github-token'),
      process.env.GITHUB_TOKEN,
    ];
    console.error('Bug RCA failed. ' + redact(error.message, secrets));
    process.exitCode = 1;
  });
}
