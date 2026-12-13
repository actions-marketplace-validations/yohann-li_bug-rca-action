import { subscriptionWorkflow } from './github-event.mjs';

export function redact(value, secrets = []) {
  let text = String(value ?? '');
  for (const secret of [...new Set(secrets.filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  )) {
    for (const spelling of new Set([secret, encodeURIComponent(secret)]))
      text = text.replaceAll(spelling, '[REDACTED]');
  }
  return text.replace(/\bBearer[ \t]+[^\s"'<>`]+/gi, 'Bearer [REDACTED]');
}

const badges = {
  success: '✅ Success',
  failed: '❌ Failed',
  cancelled: '⚪ Cancelled',
  running: '🟡 Running',
};

const subscriptionStopHints = {
  global_timeout:
    'The investigation reached the configured timeout before completing. Retry or increase `timeout-ms`.',
  tool_limit:
    'The investigation reached the configured tool-call budget before completing. Retry or increase `max-tool-calls`.',
  final_report_invalid:
    'Codex stopped before submitting a complete structured evidence review (for example due to an upstream provider interruption). Select Codex again to retry.',
  acpx_execution_failed:
    'The Codex ACP session exited unexpectedly before completion. Check the workflow run logs and select Codex again to retry.',
};

function evidenceText(value) {
  return String(value).replace(
    /[&<>"'\x60*_[\]~:@.]/g,
    (char) => `&#${char.charCodeAt(0)};`,
  );
}

function evidenceFacts(facts, plain) {
  return Object.entries(facts)
    .map(([key, value]) => `<code>${plain(key)}=${plain(value)}</code>`)
    .join(', ');
}

export function formatSubscriptionComment({
  repo,
  env,
  run,
  failure,
  finding,
  selectionCleared,
  credentialRefreshed,
  secrets,
}) {
  const project = `https://github.com/${repo}`;
  const runId = /^\d+$/.test(env.GITHUB_RUN_ID ?? '') ? env.GITHUB_RUN_ID : '';
  const workflow = subscriptionWorkflow(repo, env);
  const workflowLink =
    workflow && /^[a-f0-9]{40}$/.test(env.GITHUB_WORKFLOW_SHA ?? '')
      ? `[${workflow}](${project}/blob/${env.GITHUB_WORKFLOW_SHA}/${workflow})`
      : 'the GitHub Actions workflow';
  const completed = run?.status === 'success';
  const { reproduction, cause, workflowOutcome } = finding ?? {};
  const plain = (value) => evidenceText(redact(value, secrets));
  const execution = completed
    ? 'The Bug RCA Action completed the Codex analysis.'
    : run?.status === 'cancelled'
      ? 'Codex analysis was cancelled.'
      : 'Codex analysis did not complete.';
  const stopHint =
    !completed && !failure && run?.status !== 'cancelled'
      ? subscriptionStopHints[run?.stopReason]
      : undefined;
  return redact(
    [
      '## Bug RCA',
      '',
      '### Workflow result',
      '',
      `${execution}${runId ? ` [GitHub Actions run](${project}/actions/runs/${runId})` : ''}`,
      ...(failure ? ['', failure.message] : stopHint ? ['', stopHint] : []),
      '',
      '### Defect conclusion',
      '',
      completed
        ? cause
          ? 'The reproduction and cited source support the root cause below. The assessment is pending review.'
          : 'Pending review. A source-supported root cause was not established.'
        : 'Not assessed. The analysis did not complete.',
      ...(completed && cause
        ? [
            '',
            `**Root cause:** ${plain(cause.text)}`,
            '',
            ...cause.sources.map(({ file, startLine, endLine }) => {
              const anchor =
                startLine === endLine
                  ? `L${startLine}`
                  : `L${startLine}-L${endLine}`;
              return `- Source: [${file}:${startLine}](${project}/blob/${cause.baseSha}/${file}#${anchor})`;
            }),
          ]
        : []),
      ...(reproduction
        ? [
            '',
            '### Reproduction',
            '',
            `- Input: <code>${plain(reproduction.input)}</code>`,
            ...(reproduction.expected
              ? [`- Expected: ${evidenceFacts(reproduction.expected, plain)}`]
              : []),
            `- Observed: ${evidenceFacts(reproduction.actual, plain)}`,
            ...(reproduction.exitCode === undefined
              ? []
              : [`- Recorded check exit code: ${reproduction.exitCode}`]),
            ...(reproduction.comparison
              ? [
                  `- Controlled comparison: ${evidenceFacts(reproduction.comparison, plain)}`,
                ]
              : []),
            `- Evidence: ${reproduction.origin === 'workflow' ? 'independent workflow reproduction' : 'recorded RCA check'}${runId ? ` · [GitHub Actions run](${project}/actions/runs/${runId})` : ''}.`,
          ]
        : []),
      ...(workflowOutcome ? ['', `CI reproduction · ${plain(workflowOutcome)}`] : []),
      '',
      '### Key evidence',
      '',
      `- Entry point: ${workflowLink} → Bug RCA Action (Codex subscription). The result is posted back to this Issue.`,
      selectionCleared
        ? '- The Action cleared the Codex selection.'
        : '- The Codex selection was already absent when the Action checked it.',
      ...(typeof credentialRefreshed === 'boolean'
        ? [
            credentialRefreshed
              ? '- Encrypted sign-in state was saved with refreshed credentials.'
              : '- The existing Codex login was reused and its encrypted state saved.',
          ]
        : []),
      ...(runId ? ['', `<!-- bug-rca-actions-run:${runId} -->`] : []),
    ].join('\n'),
    secrets,
  );
}

export function formatComment({
  run,
  report,
  previewUrl,
  shouldUploadArtifacts,
  secrets,
  workflowEvidence,
}) {
  const clean = (value) => redact(value, secrets);
  const badge =
    run.result?.verificationStatus === 'pending_review'
      ? '🟡 Pending review'
      : (badges[run.status] ?? '⚪ Unknown');
  const context = [
    '## Bug RCA',
    '',
    `**${badge}** · Run \`${run.id}\`${run.stopReason ? ` · ${run.stopReason}` : ''}`,
    ...(previewUrl
      ? [
          '',
          `Preview URL · <${previewUrl.replace(/[<>]/g, encodeURIComponent)}>`,
        ]
      : []),
    '',
  ].join('\n');
  const details = clean(
    [workflowEvidence, report ||
      run.errorMessage ||
      run.result?.reason ||
      'No report was produced.'].filter(Boolean).join('\n\n'),
  );
  const privacy = shouldUploadArtifacts
    ? 'The workflow is configured to upload the run archive. Artifact access follows the repository’s GitHub Actions permissions and visibility.'
    : 'Artifact upload is disabled for this run.';
  const footer = `\n\n${privacy}\n\n---\n_Generated by Bug RCA (Evidence-Gated)._`;
  const body =
    details.length > 58_000
      ? details.slice(0, 58_000) + '\n\n_Report truncated._'
      : details;
  return clean(context) + '\n' + body + footer;
}
