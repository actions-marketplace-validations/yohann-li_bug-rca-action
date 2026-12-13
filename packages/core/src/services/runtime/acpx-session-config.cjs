const fs = require('node:fs');
const path = require('node:path');
const {
  uuid,
  maxReport,
  bounded,
  matches,
  keys,
  integer,
  array,
} = require('./acpx-session-shared.cjs');

function readTask(dir, request) {
  const task =
    request.task ??
    JSON.parse(fs.readFileSync(path.join(dir, 'input.jsonl'), 'utf8'));
  const screenshot = task.mode === 'screenshot';
  const { archiveScope } = task;
  if (
    (task.mode !== undefined &&
      !['analysis', 'screenshot'].includes(task.mode)) ||
    (request.mode &&
      request.mode !== (screenshot ? 'acpx-screenshot' : 'acpx-sessions')) ||
    !matches(uuid, task.invocationId) ||
    (request.invocation && request.invocation !== task.invocationId) ||
    (archiveScope !== undefined &&
      (!keys(archiveScope, ['analysisId', 'traceId']) ||
        !matches(uuid, archiveScope.analysisId) ||
        !matches(/^[a-f0-9]{32}$/, archiveScope.traceId) ||
        (!screenshot && task.analysisId !== archiveScope.analysisId))) ||
    !bounded(task.prompt, maxReport) ||
    (task.captureReplay !== undefined &&
      (screenshot || task.captureReplay !== true)) ||
    !integer(task.deadline, 1, 8_640_000_000_000_000) ||
    (task.model !== undefined && !bounded(task.model, 1000))
  )
    throw Error('Invalid ACP invocation request');
  if (
    screenshot &&
    !array(
      task.attachments,
      0,
      30,
      (attachment) =>
        keys(attachment, ['mediaType', 'data']) &&
        matches(/^image\/(png|jpeg|gif|webp)$/, attachment.mediaType) &&
        matches(/^[A-Za-z0-9+/]+={0,2}$/, attachment.data),
    )
  )
    throw Error('Invalid ACP screenshot attachments');
  return task;
}

function resolveRuntime(runtimeModulesDir) {
  return require.resolve('acpx/runtime',
    runtimeModulesDir ? { paths: [runtimeModulesDir] } : undefined);
}

module.exports = { readTask, resolveRuntime };
