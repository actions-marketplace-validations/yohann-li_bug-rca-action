import { workflowPath } from './github-event.mjs';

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

const stopHints = {
  global_timeout:
    'The investigation reached the configured timeout before completing. Retry or increase `timeout-ms`.',
  tool_limit:
    'The investigation reached the configured tool-call budget before completing. Retry or increase `max-tool-calls`.',
  final_report_invalid:
    'The agent stopped before submitting a complete structured evidence review (for example due to an upstream provider interruption). post /rca again to retry.',
  acpx_execution_failed:
    'The ACP session exited unexpectedly before completion. Check the workflow run logs and post /rca again to retry.',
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

export function formatComment({ repo, env, run, finding, secrets }) {
  const project = `https://github.com/${repo}`;
  const runId = /^\d+$/.test(env.GITHUB_RUN_ID ?? '') ? env.GITHUB_RUN_ID : '';
  const workflow = workflowPath(repo, env);
  const workflowLink =
    workflow && /^[a-f0-9]{40}$/.test(env.GITHUB_WORKFLOW_SHA ?? '')
      ? `[${workflow}](${project}/blob/${env.GITHUB_WORKFLOW_SHA}/${workflow})`
      : 'the GitHub Actions workflow';
  const completed = run?.status === 'success';
  const { reproduction, cause, workflowOutcome } = finding ?? {};
  const plain = (value) => evidenceText(redact(value, secrets));
  const execution = completed
    ? 'The Bug RCA Action completed the investigation.'
    : run?.status === 'cancelled'
      ? 'The investigation was cancelled.'
      : 'The investigation did not complete.';
  const stopHint =
    !completed && run?.status !== 'cancelled'
      ? stopHints[run?.stopReason]
      : undefined;
  return redact(
    [
      '## Bug RCA',
      '',
      '### Workflow result',
      '',
      `${execution}${runId ? ` [GitHub Actions run](${project}/actions/runs/${runId})` : ''}`,
      ...(stopHint ? ['', stopHint] : []),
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
      ...(workflowOutcome
        ? ['', `CI reproduction · ${plain(workflowOutcome)}`]
        : []),
      '',
      '### Key evidence',
      '',
      `- Entry point: ${workflowLink} → Bug RCA Action. The result is posted back to this Issue.`,
      ...(run?.id
        ? [`- Investigation ID: ${run.id} · commit ${env.GITHUB_SHA}`]
        : []),
      ...(runId ? ['', `<!-- bug-rca-actions-run:${runId} -->`] : []),
    ].join('\n'),
    secrets,
  );
}
