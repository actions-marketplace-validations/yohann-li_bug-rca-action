import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const defaultAssociations = 'OWNER,MEMBER,COLLABORATOR';

export const rcaFieldName = 'Run RCA';
export const rcaFieldOption = 'Codex';

export function subscriptionWorkflow(repo, env) {
  const ref = env.GITHUB_WORKFLOW_REF ?? '';
  if (!ref.toLowerCase().startsWith(repo.toLowerCase() + '/')) return undefined;
  return /^(\.github\/workflows\/[\w.-]+\.ya?ml)@refs\//.exec(
    ref.slice(repo.length + 1),
  )?.[1];
}
const providers = {
  claude: { prefix: 'BUG_RCA_CLAUDE', url: 'https://api.anthropic.com' },
  codex: { prefix: 'BUG_RCA_OPENAI', url: 'https://api.openai.com/v1' },
};

export function input(env, name, fallback = '') {
  return (
    env['INPUT_' + name.toUpperCase().replaceAll('-', '_')]?.trim() ||
    env['INPUT_' + name.toUpperCase()]?.trim() ||
    fallback
  );
}

export function httpUrl(value, name, { allowQuery = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {}
  if (
    !/^https?:\/\//i.test(value) ||
    !url ||
    url.username ||
    url.password ||
    /[\r\n\0]/.test(value) ||
    (!allowQuery && /[?#]/.test(value))
  ) {
    throw new Error(
      `${name} must be an HTTP(S) URL without credentials${allowQuery ? '' : ', a query, or a fragment'}.`,
    );
  }
  return url;
}

function number(value, name, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (
    !/^\d+$/.test(value) ||
    !Number.isSafeInteger(parsed) ||
    parsed < min ||
    parsed > max
  )
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  return parsed;
}

function flag(value, name) {
  if (value === 'true' || value === 'false') return value === 'true';
  throw new Error(`${name} must be true or false.`);
}

export async function parseGitHubEvent(env) {
  if (!env.GITHUB_EVENT_PATH) throw new Error('GITHUB_EVENT_PATH is required.');
  const payload = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  const subscription = input(env, 'auth-mode') === 'codex-subscription';
  let selection;
  if (
    env.GITHUB_EVENT_NAME === 'issues' &&
    (subscription || ['field_added', 'field_removed'].includes(payload.action))
  ) {
    const field = payload.issue_field;
    const value = payload.issue_field_value;
    if (
      !subscription ||
      payload.action !== 'field_added' ||
      payload.issue?.pull_request ||
      field?.name !== rcaFieldName ||
      field.field_type !== 'single_select' ||
      !Number.isSafeInteger(field.id) ||
      field.id < 1 ||
      String(field.id) !== input(env, 'subscription-field-id') ||
      !Number.isSafeInteger(value?.id) ||
      value.id < 1 ||
      !Number.isSafeInteger(value.value_id) ||
      value.value_id < 1 ||
      String(value.value_id) !== input(env, 'subscription-option-id') ||
      (value.option &&
        (value.option.id !== value.value_id ||
          value.option.name !== rcaFieldOption)) ||
      payload.changes?.issue_field_value?.from?.value_id === value.value_id
    ) {
      return {
        skipped: true,
        reason: 'No new Codex selection was set on the configured Issue field.',
      };
    }
    selection = {
      fieldId: field.id,
      optionId: value.value_id,
      valueId: value.id,
    };
  }
  let commentPreview;
  if (env.GITHUB_EVENT_NAME === 'issue_comment') {
    if (payload.issue?.pull_request)
      return {
        skipped: true,
        reason: 'This comment belongs to a pull request.',
      };
    const command = input(env, 'trigger-command', '/rca');
    const firstLine = payload.comment?.body?.trim().split(/\r?\n/, 1)[0] ?? '';
    const [trigger, argument, ...extra] = firstLine.split(/\s+/);
    if (trigger !== command)
      return {
        skipped: true,
        reason: 'The comment did not match the trigger command.',
      };
    const allowed = input(env, 'allowed-associations', defaultAssociations)
      .split(',')
      .map((item) => item.trim().toUpperCase());
    if (!allowed.includes(payload.comment?.author_association))
      return {
        skipped: true,
        reason: 'The commenter is outside allowed-associations.',
      };
    if (extra.length)
      throw new Error('Use the trigger command with at most one preview URL.');
    if (argument)
      commentPreview = httpUrl(argument, 'Comment preview URL', {
        allowQuery: true,
      }).href;
  }

  const repository = payload.repository ?? {};
  const repo = env.GITHUB_REPOSITORY || repository.full_name;
  if (
    !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repo ?? '') ||
    /\/\.{1,2}$/.test(repo)
  )
    throw new Error('GITHUB_REPOSITORY must be an owner/repository pair.');
  const issueNumber = number(
    input(env, 'issue-number') || String(payload.issue?.number ?? ''),
    'issue-number',
  );
  if (
    (env.GITHUB_EVENT_NAME === 'issue_comment' || selection) &&
    issueNumber !== payload.issue?.number
  )
    throw new Error(
      'issue-number must match the issue that triggered the workflow.',
    );
  const rawPreview = input(env, 'preview-url');
  const previewUrl = rawPreview
    ? httpUrl(rawPreview, 'preview-url', { allowQuery: true }).href
    : commentPreview;
  const upload = input(env, 'upload-artifacts', 'auto');
  return {
    skipped: false,
    actor:
      env.GITHUB_EVENT_NAME === 'issue_comment'
        ? payload.comment?.user
        : payload.sender,
    sender: payload.sender,
    selection,
    eventAction: payload.action,
    repository,
    repo,
    issue: payload.issue?.number === issueNumber ? payload.issue : undefined,
    issueNumber,
    previewUrl,
    shouldUploadArtifacts:
      upload === 'auto'
        ? repository.private === true
        : flag(upload, 'upload-artifacts'),
    postComment: subscription && flag(input(env, 'post-comment', 'true'), 'post-comment'),
  };
}

function gitRevision(cwd, ...args) {
  try {
    return execFileSync('git', args, {
      cwd,
      timeout: 5_000,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function buildAnalysis(event, issue, env) {
  const { repo, repository, issueNumber, previewUrl } = event;
  const agent = input(env, 'agent', 'codex');
  if (!Object.hasOwn(providers, agent))
    throw new Error('agent must be claude or codex.');
  const apiKey = input(env, 'api-key');
  const model = input(env, 'model');
  const subscription =
    input(env, 'auth-mode', 'api-key') === 'codex-subscription';
  const backend = input(env, 'runtime-backend', 'docker');
  if (!['docker', 'local-process'].includes(backend))
    throw new Error('runtime-backend must be docker or local-process.');
  if (backend === 'local-process' && subscription)
    throw new Error('Codex subscription requires the Linux Docker backend.');
  const sandboxImage = input(env, 'sandbox-image');
  if (backend === 'docker' && !sandboxImage)
    throw new Error('Set sandbox-image to the published or locally built Bug RCA sandbox image.');
  if (!subscription && (!apiKey || /[\r\n\0]/.test(apiKey)))
    throw new Error(`Set api-key to the API key for ${agent}.`);
  if (
    (!model && !subscription) ||
    model.length > 1000 ||
    /[\r\n\0]/.test(model)
  )
    throw new Error(`Set model to a valid model ID for ${agent}.`);
  const { prefix, url } = providers[agent];
  const baseUrl = input(env, 'base-url', url);
  httpUrl(baseUrl, 'base-url');
  const effort = input(env, 'codex-effort');
  if (
    effort &&
    (agent !== 'codex' || !['low', 'medium', 'high', 'xhigh'].includes(effort))
  )
    throw new Error(
      'codex-effort requires agent: codex and must be low, medium, high, or xhigh.',
    );

  const timeoutMs = number(
    input(env, 'timeout-ms', '900000'),
    'timeout-ms',
    60_000,
    2_147_483_647,
  );
  const toolCalls = number(
    input(env, 'max-tool-calls', '400'),
    'max-tool-calls',
  );
  const config = {
    BUG_RCA_RUNTIME_BACKEND: backend,
    BUG_RCA_DOCKER_MODE: 'local',
    BUG_RCA_ACPX_IMAGE: sandboxImage,
    BUG_RCA_AGENT: agent,
    ...(!subscription
      ? { [prefix + '_API_KEY']: apiKey, [prefix + '_BASE_URL']: baseUrl }
      : {}),
    ...(model ? { [prefix + '_MODEL']: model } : {}),
    BUG_RCA_TIMEOUT_MS: String(timeoutMs),
    BUG_RCA_MAX_TOOL_CALLS: String(toolCalls),
    ...(effort ? { BUG_RCA_CODEX_EFFORT: effort } : {}),
  };
  for (const key of [
    'BUG_RCA_SANDBOX_MEMORY',
    'BUG_RCA_SANDBOX_CPUS',
    'BUG_RCA_MIN_FREE_GB',
  ]) {
    if (env[key] !== undefined) config[key] = env[key];
  }
  if (subscription && env.BUG_RCA_CODEX_APPARMOR_PROFILE === 'bug-rca-codex')
    config.BUG_RCA_CODEX_APPARMOR_PROFILE = env.BUG_RCA_CODEX_APPARMOR_PROFILE;
  const workspace = path.resolve(env.GITHUB_WORKSPACE || '.');
  const profiles = input(env, 'project-profiles-dir');
  if (profiles)
    config.BUG_RCA_PROJECT_PROFILES_DIR = path.resolve(workspace, profiles);

  const namedBranch =
    !env.GITHUB_REF || env.GITHUB_REF_TYPE === 'branch'
      ? env.GITHUB_REF_NAME
      : undefined;
  const branch = env.GITHUB_REF?.startsWith('refs/heads/')
    ? env.GITHUB_REF.slice('refs/heads/'.length)
    : namedBranch || repository.default_branch;
  const baseSha = env.GITHUB_SHA || gitRevision(workspace, 'rev-parse', 'HEAD');
  if (
    !/^[a-z0-9][a-z0-9._/-]{0,255}$/i.test(branch ?? '') ||
    branch.includes('..') ||
    branch.includes('//')
  )
    throw new Error('Set the workflow ref to an available Git branch.');
  if (!/^[a-f0-9]{40}$/.test(baseSha))
    throw new Error(
      'A full commit SHA is required. Check out the workflow branch or set GITHUB_SHA.',
    );
  const [owner, repoName] = repo.split('/');
  const localRoot = gitRevision(workspace, 'rev-parse', '--show-toplevel');
  const useCheckout =
    localRoot &&
    path.resolve(localRoot) === workspace &&
    gitRevision(workspace, 'rev-parse', 'HEAD') === baseSha &&
    gitRevision(workspace, 'rev-parse', '--verify', 'refs/heads/' + branch) ===
      baseSha &&
    gitRevision(workspace, 'rev-parse', '--is-shallow-repository') === 'false';
  if (!useCheckout && repository.private === true)
    throw new Error(
      'Private repositories require a full checkout of the workflow branch (actions/checkout with fetch-depth: 0).',
    );
  if (backend === 'local-process') {
    if (!useCheckout)
      throw new Error('local-process requires a trusted full checkout of the workflow branch.');
    const projectPath = input(env, 'project-path', env.RCA_PROJECT_PATH || env.PATH);
    if (!projectPath) throw new Error('Set up the project interpreter before running local-process.');
    config.BUG_RCA_PROJECT_PATH = projectPath;
  }
  const server = httpUrl(
    env.GITHUB_SERVER_URL || 'https://github.com',
    'GITHUB_SERVER_URL',
  );
  if (server.protocol !== 'https:' || server.pathname !== '/')
    throw new Error('GITHUB_SERVER_URL must be an HTTPS origin.');
  const gitUrl = useCheckout
    ? workspace
    : new URL(`/${owner}/${repoName}.git`, server).href;
  if (gitUrl.length > 2048 || /[\u0000-\u001f\u007f]/.test(gitUrl))
    throw new Error('The repository location is invalid.');

  if (
    typeof issue?.title !== 'string' ||
    !issue.title.trim() ||
    issue.title.length > 500
  )
    throw new Error('The issue must have a title of at most 500 characters.');
  if (
    issue.body != null &&
    (typeof issue.body !== 'string' || issue.body.length > 200_000)
  )
    throw new Error(
      'The issue body must be text of at most 200,000 characters.',
    );
  const repoKey =
    repoName
      .replace(/[^A-Za-z0-9_-]/g, '-')
      .replace(/^[^A-Za-z0-9]+/, '')
      .slice(0, 64) || 'repo';
  const issueText = issue.body ?? '';
  const workflow = subscription ? subscriptionWorkflow(repo, env) : undefined;
  const descriptionText = subscription
    ? [
        'GitHub Action execution context:',
        `This investigation was started by issues.field_added in ${workflow ?? 'the GitHub Actions workflow'} and runs in the Bug RCA Action using the official Codex CLI subscription. Its result callback is a GitHub Issue comment on this Issue.`,
        'If the Issue asks about the subscription runner or result callback, use this workflow and its Bug RCA Action step as the entry point. The checked-out repository is the investigation target. Use its application code only where it relates to the behavior described in the Issue.',
        '',
        'Issue description:',
        issueText,
      ].join('\n')
    : issueText;
  return {
    config,
    analysisInput: {
      bugSnapshot: {
        bugId: `${repo}#${issueNumber}`,
        serialNumber: String(issueNumber),
        subject: issue.title.trim(),
        descriptionText,
        ...(previewUrl
          ? { observedBehavior: `Preview URL: ${previewUrl}` }
          : {}),
      },
      repository: { repoKey, gitUrl, branch, baseSha },
      executionPolicy: {
        enforcement: 'recorded',
        maxCheckMs: Math.min(timeoutMs, 120_000),
      },
    },
  };
}
