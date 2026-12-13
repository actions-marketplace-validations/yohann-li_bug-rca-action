const {
  keys,
  maxReport,
  object,
  RunFailure,
} = require('./acpx-session-shared.cjs');

const reportSource = 'host-assembly-v1';

function quoteReportText(text) {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => '    ' + line)
    .join('\n');
}

function hasCompleteOutput(record) {
  return (
    record.outputTruncated === false &&
    record.stopReason === null &&
    Number.isInteger(record.exitCode) &&
    record.signal === null &&
    record.spawnError === null &&
    record.script.postExecutionIntegrity === 'unchanged'
  );
}

function structuredObservation(record) {
  if (!hasCompleteOutput(record)) return null;
  let output;
  try {
    output = JSON.parse(record.stdout);
  } catch {
    return null;
  }
  if (
    !keys(output, ['input', 'actual', 'expected']) ||
    !Object.hasOwn(output, 'input') ||
    !Object.hasOwn(output, 'actual')
  )
    return null;
  return output;
}

function receiptFact({ record, sessionId, name }) {
  return {
    artifactRef: record.artifactRef,
    recordSha256: record.recordSha256,
    sessionId,
    tool: name,
    exitCode: record.exitCode,
    signal: record.signal,
    stopReason: record.stopReason,
    spawnError: record.spawnError,
    outputTruncated: record.outputTruncated,
    elapsedMs: record.elapsedMs,
    scriptIntegrity: record.script.postExecutionIntegrity,
    sourceVersions: record.sourceVersions,
    scriptSha256: record.script.sha256,
    planId: record.testSelection?.planId ?? null,
  };
}

function formatOutput(stdout, stderr) {
  if (!stdout.trim()) {
    return { output: stderr, stream: 'stderr' };
  }
  try {
    // Preserve numeric literals exactly, including integers beyond MAX_SAFE_INTEGER.
    const parsed = JSON.parse(stdout, (_key, value, context) =>
      typeof value === 'number' ? JSON.rawJSON(context.source) : value,
    );
    if (object(parsed) && Object.hasOwn(parsed, 'input')) {
      const { input, expected, ...output } = parsed;
      const actual =
        Object.hasOwn(output, 'actual') && keys(output, ['actual'])
          ? output.actual
          : output;
      return {
        input: JSON.stringify(input, null, 2),
        expected: JSON.stringify(expected, null, 2),
        output: JSON.stringify(actual, null, 2),
        stream: 'stdout',
      };
    }
    return { output: JSON.stringify(parsed, null, 2), stream: 'stdout' };
  } catch {
    return { output: stdout, stream: 'stdout' };
  }
}

function reportObservation(record) {
  if (!hasCompleteOutput(record)) return '';
  const { input, expected, output, stream } = formatOutput(record.stdout, record.stderr);
  const executionInput = JSON.stringify(
    {
      planId: record.testSelection?.planId,
      coverage: record.testSelection?.coverage,
      sourceVersions: record.sourceVersions,
      scriptSha256: record.script.sha256,
    },
    null,
    2,
  );
  return [
    '**Reproduction Input**',
    '',
    input === undefined
      ? 'The script did not output separate arguments. Below is the execution input recorded in the receipt.'
      : quoteReportText(input),
    '',
    quoteReportText(executionInput),
    '',
    `**Actual Output (${stream})**`,
    '',
    output.trim() ? quoteReportText(output.trimEnd()) : 'This execution produced no output.',
    ...(expected === undefined
      ? []
      : ['', '**Expected Output (Declared by Script)**', '', quoteReportText(expected)]),
  ].join('\n');
}

function resolveExecutionReceiptLinks(report, artifacts) {
  const archived = new Map(
    artifacts.map(({ source, archivedAs, sha256 }) => [
      `${source}:${sha256}`,
      archivedAs,
    ]),
  );
  return report.replace(
    /^\[Raw receipt\]\(\.\/(check-[a-f0-9-]{36}\.record\.json)\) · SHA-256 `([a-f0-9]{64})`$/gm,
    (_link, source, sha256) => {
      const file = archived.get(`${source}:${sha256}`);
      const label =
        file && /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(file)
          ? `[Raw receipt](./${file})`
          : 'Raw receipt not archived or hash mismatch';
      return `${label} · SHA-256 \`${sha256}\``;
    },
  );
}

function receiptHeading({ record, sessionId, name }) {
  const exitCode = Number.isInteger(record.exitCode) ? record.exitCode : 'none';
  return [
    `### Execution Receipt \`${record.artifactRef}\``,
    '',
    `[Raw receipt](./${record.artifactRef}.record.json) · SHA-256 \`${record.recordSha256}\``,
    '',
    `Exit code \`${exitCode}\` · Tool \`${name}\``,
    '',
    quoteReportText(JSON.stringify({ sessionId })),
  ].join('\n');
}

function assembleReport(sessions, receipts, review) {
  const lines = [
    '# Bug Root Cause Analysis',
    '',
    "Assembled by the host from the entry session's item-by-item review and verified execution receipts.",
    '',
    '## Execution Observations',
    '',
    `${receipts.length} verified receipts in total. Script assertions, expectations, and conclusions still require verification against the original records.`,
  ];
  let remaining = 60_000;
  let displayed = 0;
  let omitted = false;
  for (const receipt of receipts) {
    const heading = receiptHeading(receipt);
    const observation = reportObservation(receipt.record);
    const fits =
      observation && heading.length + observation.length + 4 <= remaining;
    const detail = fits
      ? observation
      : observation
        ? 'Output exceeds the inline report limit; inspect the raw receipt.'
        : 'Execution did not leave complete verifiable output; inspect the raw receipt.';
    const block = heading + '\n\n' + detail;
    if (block.length + 2 > remaining) {
      omitted = true;
      break;
    }
    lines.push('', block);
    remaining -= block.length + 2;
    if (fits) displayed++;
  }
  if (!displayed && !omitted)
    lines.push('', 'Pending: no complete execution observations could be displayed inline for this run.');
  if (omitted)
    lines.push('', 'Some receipts exceeded the inline report limit; see the execution receipt index in the archive.');
  lines.push('', '## Entry Session Item-by-Item Review');
  for (const item of review.items) {
    lines.push(
      '',
      quoteReportText(
        `${item.id}\nObservation: ${item.observation}\nClassification: ${item.classification}\nBasis: ${item.basis}`,
      ),
    );
    for (const ref of item.references)
      lines.push(quoteReportText('Reference: ' + JSON.stringify(ref)));
    if (item.causality.status === 'compared') {
      const { cause, alternative, referenceIndex, samples } = item.causality;
      lines.push(
        quoteReportText(`Causal comparison (actual values verified): ${cause} / ${alternative}`),
        quoteReportText(JSON.stringify({
          reference: item.references[referenceIndex],
          samples,
        })),
      );
    } else if (item.causality.status === 'pending') {
      lines.push(quoteReportText('Root cause pending'));
    }
    for (const pending of item.pending)
      lines.push(
        quoteReportText(
          `Pending: ${pending.question}\nMissing evidence: ${pending.neededEvidence}\n` +
            `Follow-up ${pending.status === 'blocked' ? 'blocked' : 'feasible'}: ${pending.reason}`,
        ),
      );
  }
  lines.push('', '## ACP Session Handoffs', '', 'Below are the raw session transcripts for traceability and review.');
  const handoffs = [...sessions].filter(({ entry }) => entry.status === 'idle');
  const perSession = Math.min(
    12_000,
    Math.floor(75_000 / handoffs.length),
  );
  for (const { entry, firstOutput, output } of handoffs) {
    const role = 'Entry Session Review';
    lines.push(
      '',
      `### ${role}`,
      '',
      quoteReportText(`Session: ${entry.sessionId}`),
    );
    const allTurns = entry.turns > 1 ? [firstOutput, output] : [output];
    for (const text of allTurns.filter((item) => item?.trim())) {
      const limit = Math.floor(perSession / allTurns.length);
      const excerpt = quoteReportText(text.slice(0, limit));
      lines.push('', excerpt.slice(0, limit));
      if (text.length > limit || excerpt.length > limit)
        lines.push('', 'Only part of the handoff is shown inline; see the session archive for the full transcript.');
    }
  }
  const report = lines.join('\n') + '\n';
  if (report.length > maxReport)
    throw new RunFailure(
      'final_report_invalid',
      'Host report exceeds the report limit',
    );
  return report;
}

module.exports = {
  reportSource,
  structuredObservation,
  receiptFact,
  assembleReport,
  resolveExecutionReceiptLinks,
};
