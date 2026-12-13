const { constants } = require('node:fs');
const { lstat, open, realpath } = require('node:fs/promises');
const path = require('node:path');

const receiptLimit = 8192;
const receiptFile = 'workflow-reproduction.json';
const positiveId = /^[1-9][0-9]*$/;
const commitId = /^[a-f0-9]{40}$/;
const repoName = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;
const sourcePath = /^[\w.-]+(?:\/[\w.-]+)*$/;

function shortText(value, limit) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= limit &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function facts(value) {
  if (!record(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.length <= 8 &&
    entries.every(
      ([key, fact]) =>
        /^[A-Za-z][\w-]{0,39}$/.test(key) &&
        (typeof fact === 'boolean' ||
          Number.isFinite(fact) ||
          shortText(fact, 180)),
    )
  );
}

function hasFields(value, fields) {
  return (
    record(value) && Object.keys(value).every((key) => fields.includes(key))
  );
}

function covers(expected, actual) {
  return (
    facts(expected) &&
    facts(actual) &&
    Object.keys(expected).every((key) => Object.hasOwn(actual, key))
  );
}

function validIntervention(edit, expected) {
  return (
    hasFields(edit, ['file', 'line', 'before', 'after', 'actual']) &&
    shortText(edit.file, 240) &&
    sourcePath.test(edit.file) &&
    edit.file.split('/').every((part) => part !== '.' && part !== '..') &&
    Number.isSafeInteger(edit.line) &&
    edit.line > 0 &&
    shortText(edit.before, 240) &&
    shortText(edit.after, 240) &&
    edit.before !== edit.after &&
    covers(expected, edit.actual) &&
    Object.entries(expected).every(([key, value]) => edit.actual[key] === value)
  );
}

function validateWorkflowReproduction(receipt, binding = {}) {
  const root = [
    'version',
    'repo',
    'issue',
    'commit',
    'runId',
    'attempt',
    'status',
  ];
  const observed = receipt?.status === 'observed';
  const details = observed
    ? ['input', 'expected', 'actual', 'comparison', 'intervention', 'exitCode']
    : receipt?.status === 'execution_failed'
      ? ['reason', 'exitCode']
      : ['reason'];
  if (!(
    hasFields(receipt, [...root, ...details]) &&
    receipt.version === 2 &&
    typeof receipt.repo === 'string' &&
    repoName.test(receipt.repo) &&
    Number.isSafeInteger(receipt.issue) &&
    receipt.issue > 0 &&
    typeof receipt.commit === 'string' &&
    commitId.test(receipt.commit) &&
    typeof receipt.runId === 'string' &&
    positiveId.test(receipt.runId) &&
    typeof receipt.attempt === 'string' &&
    positiveId.test(receipt.attempt) &&
    Object.entries(binding).every(([key, value]) => receipt[key] === value) &&
    (observed
      ? shortText(receipt.input, 240) &&
        covers(receipt.expected, receipt.actual) &&
        Number.isInteger(receipt.exitCode) &&
        receipt.exitCode >= 0 &&
        receipt.exitCode <= 255 &&
        (receipt.comparison === undefined || facts(receipt.comparison)) &&
        (receipt.intervention === undefined ||
          (workflowMismatch(receipt) &&
            validIntervention(receipt.intervention, receipt.expected)))
      : ['preparation_failed', 'not_executed', 'execution_failed'].includes(
          receipt.status,
        ) &&
        shortText(receipt.reason, 240) &&
        (receipt.exitCode === undefined ||
          (Number.isInteger(receipt.exitCode) &&
            receipt.exitCode >= 0 &&
            receipt.exitCode <= 255))) &&
    Buffer.byteLength(JSON.stringify(receipt)) <= receiptLimit
  ))
    throw Error(
      'Invalid workflow reproduction receipt or receipt not bound to this Issue, commit and run attempt.',
    );
  return receipt;
}

function workflowMismatch(receipt) {
  return (
    receipt?.status === 'observed' &&
    Object.entries(receipt.expected).some(
      ([key, value]) => receipt.actual[key] !== value,
    )
  );
}

async function readWorkflowReproduction(file, directory, binding) {
  if (!file) return undefined;
  const root = directory && (await realpath(directory));
  const requested = path.resolve(file);
  if (
    !root ||
    !path.isAbsolute(file) ||
    path.dirname(requested) !== path.resolve(directory)
  )
    throw Error(
      'reproduction-receipt must be an absolute file directly in RUNNER_TEMP.',
    );
  const candidate = path.join(root, path.basename(requested));
  const entry = await lstat(candidate);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > receiptLimit)
    throw Error(
      'reproduction-receipt must be a bounded regular file in RUNNER_TEMP.',
    );
  const descriptor = await open(
    candidate,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await descriptor.stat();
    const matches = (info) =>
      info.isFile() &&
      info.nlink === 1 &&
      info.ino === entry.ino &&
      info.dev === entry.dev &&
      info.size === entry.size &&
      info.mtimeMs === entry.mtimeMs &&
      info.ctimeMs === entry.ctimeMs;
    if (!matches(stat))
      throw Error('reproduction-receipt changed during read.');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await descriptor.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size || !matches(await descriptor.stat()))
      throw Error('reproduction-receipt changed during read.');
    let receipt;
    try {
      receipt = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(
          bytes.subarray(0, bytesRead),
        ),
      );
    } catch {
      throw Error('reproduction-receipt must contain valid UTF-8 JSON.');
    }
    return validateWorkflowReproduction(receipt, binding);
  } finally {
    await descriptor.close();
  }
}

function workflowReproductionReport(receipt) {
  const outcomes = {
    preparation_failed: 'Project preparation failed.',
    not_executed: 'The reproduction did not run.',
    execution_failed: 'Execution produced no complete structured observation.',
  };
  const outcome =
    receipt.status === 'observed'
      ? workflowMismatch(receipt)
        ? 'A difference was observed.'
        : 'No difference was observed.'
      : outcomes[receipt.status];
  return [
    '## CI reproduction evidence',
    '',
    outcome,
    '',
    `[Verified workflow receipt](./${receiptFile})`,
    '',
    '    ' +
      JSON.stringify(receipt)
        .replaceAll('\u2028', '\\u2028')
        .replaceAll('\u2029', '\\u2029'),
  ].join('\n');
}

module.exports = {
  receiptFile,
  readWorkflowReproduction,
  validateWorkflowReproduction,
  workflowMismatch,
  workflowReproductionReport,
};
