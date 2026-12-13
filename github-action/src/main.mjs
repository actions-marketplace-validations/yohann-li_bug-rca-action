import { appendFile, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGitHubApi } from './github-api.mjs';
import { buildAnalysis, input, parseGitHubEvent } from './github-event.mjs';
import {
  formatComment,
  formatSubscriptionComment,
  redact,
} from './comment-formatter.mjs';
import { authorizeSubscription, runWithSubscription } from './subscription.mjs';
import { SubscriptionError } from './subscription-store.mjs';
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

async function reportSubscriptionFailure(archive, runId, secrets) {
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
    const trace = path.join(directory, id);
    const files = await readdir(trace).catch(() => []);
    for (const file of files.filter((value) =>
      /^model-[a-f0-9-]{36}\.jsonl$/.test(value),
    )) {
      const diagnostics = await readFile(path.join(trace, file), 'utf8').catch(
        () => '',
      );
      for (const line of diagnostics.split('\n').filter(Boolean)) {
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          ['sessions.failure', 'cli.monitor_error'].includes(row.event) &&
          typeof row.message === 'string'
        )
          console.log(
            'Bug RCA ACP failure · ' +
              redact(row.message, secrets).replace(/\s+/g, ' ').slice(0, 400),
          );
      }
    }
  }
}

export async function main(env = process.env, dependencies = {}) {
  const secrets = [
    input(env, 'api-key'),
    input(env, 'github-token'),
    env.GITHUB_TOKEN,
    input(env, 'subscription-key'),
  ];
  const event = await parseGitHubEvent(env);
  async function skip(reason) {
    await writeOutputs(env, {
      skipped: true,
      status: 'skipped',
      'should-upload-artifacts': false,
    });
    console.log('Bug RCA skipped. ' + reason);
    return { skipped: true, reason };
  }
  if (event.skipped) return skip(event.reason);

  const api = createGitHubApi({
    baseUrl: env.GITHUB_API_URL || undefined,
    token: secrets[1] || secrets[2],
    repo: event.repo,
    fetchImpl: dependencies.fetchImpl,
  });
  const authMode = input(env, 'auth-mode', 'api-key');
  if (!['api-key', 'codex-subscription'].includes(authMode))
    throw new Error('auth-mode must be api-key or codex-subscription.');
  const subscribed = authMode === 'codex-subscription';
  const binding = subscribed
    ? await authorizeSubscription(event, env, api)
    : undefined;
  const issue = event.issue?.title
    ? event.issue
    : await api.getIssue(event.issueNumber);
  if (issue.number !== event.issueNumber || issue.pull_request)
    throw new Error('The requested number must identify a repository issue.');
  const { config, analysisInput } = buildAnalysis(event, issue, env);
  const receiptPath = input(env, 'reproduction-receipt');
  const core = dependencies.core ?? await loadCore();
  const receiptCore = receiptPath && !core.readWorkflowReproduction
    ? await loadCore()
    : core;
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
    verifyWorkflowIntervention(workflowReproduction, analysisInput.repository, env.GITHUB_WORKSPACE || '.');
    analysisInput.workflowReproduction = workflowReproduction;
  }
  if (config.BUG_RCA_RUNTIME_BACKEND === 'local-process')
    analysisInput.executionPolicy = core.loadProjectTestPolicy(
      env.GITHUB_WORKSPACE || '.', analysisInput.repository,
      config.BUG_RCA_PROJECT_PATH, analysisInput.executionPolicy.maxCheckMs,
    );
  let selectionCleared;
  if (binding) {
    if (!(await api.claimFieldSelection(event.issueNumber, event.selection)))
      return skip('This Issue field selection has already been handled.');
    selectionCleared = await api.clearFieldSelection(
      event.issueNumber,
      event.selection,
    );
    console.log(
      selectionCleared
        ? 'Accepted and cleared the Issue field selection.'
        : 'Accepted the Issue field selection. The Codex option is already absent.',
    );
  }
  const { createAnalyzer } = core;
  if (typeof createAnalyzer !== 'function')
    throw new Error('The core package must export createAnalyzer.');

  const archiveRoot = await mkdtemp(
    path.join(env.RUNNER_TEMP || tmpdir(), 'bug-rca-'),
  );
  let run;
  let credentialRefreshed;
  if (subscribed) {
    // Store and post only the report after the credential transaction finishes.
    try {
      ({ result: run, refreshed: credentialRefreshed } =
        await runWithSubscription({
          env,
          repo: event.repo,
          token: secrets[1] || secrets[2],
          fetchImpl: dependencies.fetchImpl,
          store: dependencies.subscriptionStore,
          binding,
          createAnalyzer,
          archiveRoot,
          config,
          analysisInput,
          secrets,
        }));
    } catch (error) {
      if (!(error instanceof SubscriptionError))
        throw new Error('The Codex subscription run failed.');
      if (event.postComment) {
        await authorizeSubscription(event, env, api);
        await api.postComment(
          event.issueNumber,
          formatSubscriptionComment({
            repo: event.repo,
            env,
            failure: error,
            finding: issueFinding('', analysisInput.repository, env.GITHUB_WORKSPACE || '.', workflowReproduction),
            selectionCleared,
            secrets,
          }),
        );
      }
      throw error;
    }
    await authorizeSubscription(event, env, api);
  } else {
    run = await createAnalyzer({ archiveRoot, config }).analyze(analysisInput);
  }
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(run.id))
    throw new Error('The analyzer returned an invalid run ID.');
  const archive = path.join(archiveRoot, run.id);
  if (subscribed && run.status === 'failed')
    await reportSubscriptionFailure(archive, run.id, secrets);
  const replay = path.join(archiveRoot, 'replay');
  const reportFile = path.join(archive, 'evidence', 'report.md');
  const [archiveReady, replayReady, reportReady] = await Promise.all(
    [archive, replay, reportFile].map(exists),
  );
  const shouldUploadArtifacts =
    !subscribed && event.shouldUploadArtifacts && (archiveReady || replayReady);
  const outputs = {
    'run-id': run.id,
    status: run.status,
    'stop-reason': run.stopReason ?? '',
    'report-path': reportReady ? reportFile : '',
    'archive-dir': archiveReady ? archive : '',
    'replay-dir': replayReady ? replay : '',
    'should-upload-artifacts': shouldUploadArtifacts,
    ...(subscribed ? { 'credential-refreshed': credentialRefreshed } : {}),
    skipped: false,
  };
  const report = reportReady
    ? await readFile(reportFile, 'utf8')
    : run.result?.reportText;
  const comment = subscribed
    ? formatSubscriptionComment({
        repo: event.repo,
        env,
        run,
        finding: issueFinding(
          report,
          analysisInput.repository,
          env.GITHUB_WORKSPACE || '.',
          workflowReproduction,
        ),
        selectionCleared,
        credentialRefreshed,
        secrets,
      })
    : formatComment({
        run,
        report,
        ...event,
        shouldUploadArtifacts,
        secrets,
        workflowEvidence: workflowReproduction &&
          (!report || !report.startsWith('## CI reproduction evidence\n'))
          ? receiptCore.workflowReproductionReport(workflowReproduction)
          : undefined,
      });
  await writeOutputs(env, outputs);
  if (env.GITHUB_STEP_SUMMARY)
    await appendFile(env.GITHUB_STEP_SUMMARY, comment + '\n');
  if (event.postComment) await api.postComment(event.issueNumber, comment);
  if (!subscribed && input(env, 'comment-artifact') === 'true') {
    const file = path.join(archiveRoot, 'issue-comment.json');
    await writeFile(file, JSON.stringify({
      repo: event.repo,
      issue: event.issueNumber,
      runId: env.GITHUB_RUN_ID,
      attempt: env.GITHUB_RUN_ATTEMPT,
      body: comment,
    }), { flag: 'wx', mode: 0o600 });
    await writeOutputs(env, { 'comment-path': file });
  }
  return outputs;
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    const secrets = [
      input(process.env, 'api-key'),
      input(process.env, 'github-token'),
      process.env.GITHUB_TOKEN,
      input(process.env, 'subscription-key'),
    ];
    console.error('Bug RCA failed. ' + redact(error.message, secrets));
    process.exitCode = 1;
  });
}
