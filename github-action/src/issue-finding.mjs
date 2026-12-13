import { execFileSync } from 'node:child_process';

import { createHash } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import path from 'node:path';

const checkId = /^check-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sourcePath = /^[\w.-]+(?:\/[\w.-]+)*$/;

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function shortText(value, limit) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= limit &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function facts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.length <= 8 &&
    entries.every(
      ([key, item]) =>
        /^[A-Za-z][\w-]{0,39}$/.test(key) &&
        (typeof item === 'boolean' ||
          Number.isFinite(item) ||
          shortText(item, 180)),
    )
  );
}

function nativeReproduction(report, ref, repository, directory) {
  if (!directory || typeof ref !== 'string' || !checkId.test(ref)) return;
  const observations = report
    .split('\n## Execution Observations\n')[1]
    ?.split('\n## ')[0];
  const section = observations?.split(
    '\n### Execution Receipt `' + ref + '`\n',
  )[1];
  const link =
    /^\n\[Raw receipt\]\(\.\/(evidence-\d+-check-[a-f0-9-]+\.record\.json)\) · SHA-256 `([a-f0-9]{64})`\n\nExit code `(-?\d+)` · Tool `run_check`\n/.exec(
      section ?? '',
    );
  if (!link || !link[1].endsWith('-' + ref + '.record.json')) return;
  let record;
  try {
    const file = path.join(directory, link[1]);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024)
      return;
    const bytes = readFileSync(file);
    if (createHash('sha256').update(bytes).digest('hex') !== link[2]) return;
    record = JSON.parse(bytes);
  } catch {
    return;
  }
  if (
    record?.artifactRef !== ref ||
    record.exitCode !== Number(link[3]) ||
    record.signal !== null ||
    record.stopReason !== null ||
    record.spawnError !== null ||
    record.outputTruncated !== false ||
    record.script?.postExecutionIntegrity !== 'unchanged' ||
    !Array.isArray(record.sourceVersions) ||
    !record.sourceVersions.some(
      (source) =>
        source?.repoKey === repository.repoKey &&
        source.baseSha === repository.baseSha,
    )
  )
    return;
  const output = parse(record.stdout);
  if (
    !shortText(output?.input, 240) ||
    !facts(output.expected) ||
    !facts(output.actual) ||
    !Object.keys(output.expected).every((key) =>
      Object.hasOwn(output.actual, key),
    ) ||
    !Object.entries(output.expected).some(
      ([key, value]) => output.actual[key] !== value,
    )
  )
    return;
  return {
    origin: 'analysis',
    input: output.input,
    expected: output.expected,
    actual: output.actual,
    exitCode: record.exitCode,
  };
}

function verifySource(source, repository, workspace, expectedLine) {
  const { file, startLine, endLine } = source ?? {};
  if (
    !shortText(file, 240) ||
    !sourcePath.test(file) ||
    file.split('/').some((part) => ['.', '..'].includes(part)) ||
    !Number.isSafeInteger(startLine) ||
    !Number.isSafeInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine - startLine > 30
  )
    return undefined;
  try {
    const contents = execFileSync(
      'git',
      ['show', `${repository.baseSha}:${file}`],
      {
        cwd: workspace,
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    ).split(/\r?\n/);
    if (
      endLine > contents.length ||
      (expectedLine !== undefined &&
        contents[startLine - 1] !== expectedLine) ||
      !contents
        .slice(startLine - 1, endLine)
        .join('')
        .trim()
    )
      return undefined;
  } catch {
    return undefined;
  }
  return { file, startLine, endLine };
}

function interventionCause(reproduction, repository, workspace) {
  const edit = reproduction?.intervention;
  if (!edit) return undefined;
  const source = verifySource(
    { file: edit.file, startLine: edit.line, endLine: edit.line },
    repository,
    workspace,
    edit.before,
  );
  if (!source) return undefined;
  let prefix = 0;
  const addedLength = edit.after.length - edit.before.length;
  if (addedLength > 0) {
    while (
      prefix < edit.before.length &&
      edit.before[prefix] === edit.after[prefix]
    )
      prefix++;
    if (edit.before.slice(prefix) === edit.after.slice(prefix + addedLength)) {
      const addition = edit.after.slice(prefix, prefix + addedLength).trim();
      return {
        text: `The original line omits ${addition}. Adding it made the same reproduction match the expected outcome.`,
        sources: [source],
        baseSha: repository.baseSha,
      };
    }
  }
  return {
    text: 'The behavior originates in the cited source line. Changing that line alone made the same reproduction match the expected outcome.',
    sources: [source],
    baseSha: repository.baseSha,
  };
}

export function verifyWorkflowIntervention(
  reproduction,
  repository,
  workspace,
) {
  if (
    reproduction?.intervention &&
    !interventionCause(reproduction, repository, workspace)
  )
    throw Error(
      'The reproduction receipt intervention does not match its source line at the fixed commit.',
    );
}

export function issueFinding(
  report,
  repository,
  workspace,
  workflowReproduction,
  evidenceDirectory,
) {
  const text = String(report ?? '').replace(/\r\n/g, '\n');
  // The host indents all ACP output. Only read the entry handoff section.
  const entry =
    text.split('\n### Entry Session Review\n')[1]?.split(/\n### /)[0] ?? '';
  const blocks = [
    ...entry.matchAll(
      /^ {4}```bug-rca-finding[ \t]*\n((?: {4}[^\n]*\n){1,48}) {4}```[ \t]*$/gm,
    ),
  ];
  const candidate = parse(blocks.at(-1)?.[1]);
  const workflowMismatch =
    workflowReproduction?.status === 'observed' &&
    Object.entries(workflowReproduction.expected).some(
      ([key, value]) => workflowReproduction.actual[key] !== value,
    );
  const reproduction = workflowMismatch
    ? { ...workflowReproduction, origin: 'workflow' }
    : nativeReproduction(
        text,
        candidate?.receipt,
        repository,
        evidenceDirectory,
      );
  const outcomes = {
    observed: 'No difference was observed.',
    preparation_failed: 'Project preparation failed.',
    not_executed: 'The reproduction did not run.',
    execution_failed: 'Execution produced no complete structured observation.',
  };
  const workflowOutcome =
    !workflowMismatch && workflowReproduction
      ? [outcomes[workflowReproduction.status], workflowReproduction.reason]
          .filter(Boolean)
          .join(' ')
      : undefined;
  const sources =
    Array.isArray(candidate?.sources) && candidate.sources.length <= 3
      ? candidate.sources.map((source) =>
          verifySource(source, repository, workspace),
        )
      : [];
  const selectedReceipt =
    reproduction?.origin === 'workflow'
      ? candidate?.receipt === 'workflow'
      : typeof candidate?.receipt === 'string' &&
        checkId.test(candidate.receipt);
  const candidateCause =
    reproduction &&
    selectedReceipt &&
    shortText(candidate?.cause, 480) &&
    sources.length > 0 &&
    sources.every(Boolean)
      ? { text: candidate.cause, sources, baseSha: repository.baseSha }
      : undefined;
  const cause =
    interventionCause(
      workflowMismatch ? workflowReproduction : undefined,
      repository,
      workspace,
    ) ?? candidateCause;
  return { reproduction, cause, workflowOutcome };
}
