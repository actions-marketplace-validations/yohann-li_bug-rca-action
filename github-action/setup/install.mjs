import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import {
  managedAuth,
  seedSubscription,
  subscriptionKey,
  wasRefreshed,
} from '../src/subscription-store.mjs';
import { renderWorkflow, workflowFile } from './workflow.mjs';
import {
  ensureIssueField,
  issueFieldApiVersion,
  issueFieldSettings,
} from './issue-field.mjs';
import { rcaFieldName, rcaFieldOption } from '../src/github-event.mjs';
import {
  createGitHubStore,
  secretName,
  stateBranch,
  stateMarker,
  stateReleaseTag,
} from '../src/github-subscription-store.mjs';

const exec = promisify(execFile);
const workflowName = path.posix.basename(workflowFile);

async function gh(endpoint, method, body, version, timeout = 30_000) {
  const request = exec(
    'gh',
    [
      'api',
      '--hostname',
      'github.com',
      endpoint,
      ...(version ? ['-H', `X-GitHub-Api-Version: ${version}`] : []),
      ...(method ? ['--method', method, '--input', '-'] : []),
    ],
    { timeout, windowsHide: true },
  );
  request.child.stdin.on('error', () => {});
  request.child.stdin.end(body ? JSON.stringify(body) : undefined);
  const { stdout } = await request;
  return stdout ? JSON.parse(stdout) : undefined;
}

async function missing(work, pattern) {
  try {
    return await work();
  } catch (error) {
    if (!pattern.test(error.stderr ?? '')) throw error;
  }
}

function interactive(command, args, options, message) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit' });
    child.once('error', () => reject(Error(message)));
    child.once('close', (status) =>
      status === 0 ? resolve() : reject(Error(message)),
    );
  });
}

async function ensureGitHubScopes(userId, required) {
  const { stdout } = await exec(
    'gh',
    ['api', '--hostname', 'github.com', '--include', 'user'],
    {
      timeout: 15_000,
      windowsHide: true,
    },
  );
  const scopes = /^x-oauth-scopes:[ \t]*([^\r\n]*)/im.exec(stdout)?.[1];
  if (scopes === undefined) return;
  const granted = scopes.split(',').map((scope) => scope.trim());
  const needed = required.filter((scope) => !granted.includes(scope));
  if (needed.length === 0) return;
  console.log(
    'Approve the one-time GitHub permissions to install the workflow and manage the owner’s Issue field.',
  );
  await interactive(
    'gh',
    [
      'auth',
      'refresh',
      '--hostname',
      'github.com',
      '--scopes',
      needed.join(','),
    ],
    {},
    'GitHub authorization did not complete. Use a GitHub CLI login with permission to update workflow files and the owner’s Issue fields.',
  );
  if ((await gh('user')).id !== userId)
    throw Error(
      'The active GitHub account changed during workflow authorization. Reopen setup with the intended account.',
    );
}

function repositoryEligible(repo) {
  return (
    repo?.private === true &&
    repo.visibility === 'private' &&
    repo.fork === false &&
    !repo.archived &&
    repo.has_issues &&
    Number.isSafeInteger(repo.id) &&
    /^[a-z0-9][a-z0-9._/-]{0,255}$/i.test(repo.default_branch) &&
    !repo.default_branch.includes('..')
  );
}

async function chooseRepository(prompt, connect) {
  const repos = await gh(
    'user/repos?visibility=private&sort=updated&per_page=30',
  );
  const candidates = repos.filter(
    (repo) => repositoryEligible(repo) && (connect || repo.permissions?.admin),
  );
  for (const [index, repo] of candidates.entries())
    console.log(`${index + 1}. ${repo.full_name}`);
  const selection = (
    await prompt.question(
      'Private repository to configure and verify (number or OWNER/REPO) ',
    )
  ).trim();
  return /^\d+$/.test(selection)
    ? (candidates[Number(selection) - 1]?.full_name ?? '')
    : selection;
}

async function ensureStateBranch(repo) {
  const prefix = `repos/${repo}/git`;
  const marker = () =>
    missing(
      () => gh(`repos/${repo}/contents/README.md?ref=${stateBranch}`),
      /HTTP 404/,
    );
  const existing = await missing(
    () => gh(`${prefix}/ref/heads/${stateBranch}`),
    /HTTP 404/,
  );
  if (!existing) {
    const { sha: tree } = await gh(`${prefix}/trees`, 'POST', {
      tree: [
        {
          path: 'README.md',
          mode: '100644',
          type: 'blob',
          content: stateMarker,
        },
      ],
    });
    const { sha } = await gh(`${prefix}/commits`, 'POST', {
      message: 'Initialize Bug RCA login revision metadata',
      tree,
      parents: [],
    });
    await missing(
      () =>
        gh(`${prefix}/refs`, 'POST', { ref: `refs/heads/${stateBranch}`, sha }),
      /HTTP 422/,
    );
  }
  const file = await marker();
  if (
    !file ||
    Buffer.from(file.content, 'base64').toString('utf8') !== stateMarker
  )
    throw Error(
      'The repository’s Bug RCA login metadata branch is missing or has a different owner.',
    );
}

async function ensureDraftRelease(repo, existingId) {
  const endpoint = `repos/${repo.full_name}/releases`;
  if (existingId) {
    const release = await gh(`${endpoint}/${existingId}`);
    if (release?.tag_name !== stateReleaseTag || release.draft !== true)
      throw Error('The Codex login release must remain a draft.');
    return release.id;
  }
  for (let page = 1; ; page++) {
    const releases = await gh(`${endpoint}?per_page=100&page=${page}`);
    const existing = releases.find(
      ({ tag_name }) => tag_name === stateReleaseTag,
    );
    if (existing) {
      if (existing.draft !== true)
        throw Error('The Codex login release tag is already published.');
      return existing.id;
    }
    if (releases.length < 100) break;
  }
  const release = await gh(endpoint, 'POST', {
    tag_name: stateReleaseTag,
    target_commitish: repo.default_branch,
    draft: true,
    name: 'Bug RCA Codex login store',
    body: 'Bug RCA manages these encrypted Codex login assets. Keep this release in draft.',
  });
  return release.id;
}

async function setKey(repo, userId, key) {
  const request = exec(
    'gh',
    ['secret', 'set', secretName(userId), '--repo', `github.com/${repo}`],
    {
      timeout: 30_000,
      windowsHide: true,
    },
  );
  request.child.stdin.on('error', () => {});
  request.child.stdin.end(key);
  await request;
}

async function publishSourceBundle(repo, releaseId, file) {
  const bytes = await readFile(file);
  if (
    bytes.length < 18 ||
    bytes.length > 10 * 1024 * 1024 ||
    bytes[0] !== 31 ||
    bytes[1] !== 139
  )
    throw Error(
      'Supply a gzip-compressed private acceptance source bundle up to 10 MiB.',
    );
  const sha = createHash('sha256').update(bytes).digest('hex');
  const name = `acceptance-source-${sha}.tgz`;
  const route = `repos/${repo}/releases/${releaseId}/assets`;
  for (let page = 1; ; page++) {
    const assets = await gh(`${route}?per_page=100&page=${page}`);
    const existing = assets.find(
      (asset) => asset.name === name && asset.digest === `sha256:${sha}`,
    );
    if (existing) return { id: existing.id, sha };
    if (assets.length < 100) break;
  }
  // The existing GitHub login remains local. Upload source to the draft
  // release directly, with the exact digest recorded in the test workflow.
  const { stdout } = await exec(
    'gh',
    ['auth', 'token', '--hostname', 'github.com'],
    { timeout: 15_000, windowsHide: true },
  );
  const response = await fetch(
    `https://uploads.github.com/${route}?name=${name}`,
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
      headers: {
        authorization: `Bearer ${stdout.trim()}`,
        'content-type': 'application/gzip',
        accept: 'application/vnd.github+json',
      },
      body: bytes,
    },
  ).catch(() => {
    throw Error('Could not upload the private acceptance source bundle.');
  });
  if (!response.ok)
    throw Error('GitHub rejected the private acceptance source bundle.');
  const asset = await response.json();
  if (
    !Number.isSafeInteger(asset.id) ||
    asset.name !== name ||
    asset.digest !== `sha256:${sha}`
  )
    throw Error('GitHub did not confirm the private acceptance source digest.');
  return { id: asset.id, sha };
}

async function browserLogin(verifyRefresh) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bug-rca-login-'));
  try {
    await writeFile(
      path.join(dir, 'config.toml'),
      'cli_auth_credentials_store = "file"\n',
      { mode: 0o600 },
    );
    // Codex owns the browser redirect and credential exchange. Keep the local
    // GitHub credentials out of the login process.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(?:path|pathext|home|userprofile|appdata|localappdata|systemroot|windir|comspec|tmp|temp|tmpdir|display|wayland_display|xdg_runtime_dir|dbus_session_bus_address|https?_proxy|no_proxy)$/i.test(
          name,
        ),
      ),
    );
    env.CODEX_HOME = dir;
    const windows = process.platform === 'win32';
    await interactive(
      windows ? 'cmd.exe' : 'codex',
      windows ? ['/d', '/s', '/c', 'codex login'] : ['login'],
      {
        cwd: dir,
        env,
      },
      'Codex browser sign-in did not complete. Check that the official Codex CLI is on PATH.',
    );
    const auth = managedAuth(
      await readFile(path.join(dir, 'auth.json'), 'utf8'),
    );
    if (verifyRefresh)
      auth.last_refresh = new Date(Date.now() - 15 * 86_400_000).toISOString();
    return JSON.stringify(auth);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function issueRuns(repo, issue) {
  const { workflow_runs } = await gh(
    `repos/${repo}/actions/workflows/${workflowName}/runs?event=issues&per_page=30`,
  );
  return workflow_runs.filter(({ display_title }) =>
    display_title.startsWith(`Bug RCA issue ${issue} selection `),
  );
}

async function findRun(repo, issue, user, previousIds) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const run = (await issueRuns(repo, issue)).find(
      ({ id, actor }) => actor?.id === user.id && !previousIds.has(id),
    );
    if (run) return run;
    await delay(5_000);
  }
  throw Error(
    'GitHub did not start the subscription workflow. Check the repository Actions settings.',
  );
}

async function verify(repo, store, user, field, verifyRefresh, issueNumber) {
  for (let attempt = 0; attempt < 15; attempt++) {
    if (
      await missing(
        () => gh(`repos/${repo.full_name}/actions/workflows/${workflowName}`),
        /HTTP 404/,
      )
    )
      break;
    if (attempt === 14)
      throw Error(
        'GitHub has not registered the new workflow. Check the default branch and Actions settings.',
      );
    await delay(4_000);
  }
  const issuesRoute = `repos/${repo.full_name}/issues`;
  const issue = issueNumber
    ? await gh(`${issuesRoute}/${issueNumber}`)
    : await gh(issuesRoute, 'POST', {
        title: 'Bug RCA Codex subscription verification',
        body: 'This private issue verifies the Codex subscription runner and callback. Identify the program entry point and report gaps if no defect can be reproduced.',
      });
  if (issue.pull_request || issue.state !== 'open')
    throw Error('Choose an open Issue for verification.');
  const fieldsRoute = `${issuesRoute}/${issue.number}/issue-field-values`;
  const currentFields = () =>
    gh(fieldsRoute, undefined, undefined, issueFieldApiVersion);
  const key = subscriptionKey(repo.id, user.id);
  let previous = JSON.parse((await store.read(key)).bytes);
  const runs = [];
  let refreshed = false;
  for (let attempt = 0; attempt < (verifyRefresh ? 2 : 1); attempt++) {
    if (
      (await currentFields()).some(
        ({ issue_field_id }) => issue_field_id === field.id,
      )
    )
      throw Error(
        `The verification Issue already has a Run RCA selection. Check ${issue.html_url}.`,
      );
    const previousIds = new Set(
      (await issueRuns(repo.full_name, issue.number)).map(({ id }) => id),
    );
    await gh(
      fieldsRoute,
      'POST',
      {
        issue_field_values: [{ field_id: field.id, value: rcaFieldOption }],
      },
      issueFieldApiVersion,
    );
    const run = await findRun(repo.full_name, issue.number, user, previousIds);
    console.log(
      `Waiting for GitHub-hosted verification ${attempt + 1} · ${run.html_url}`,
    );
    const status = await exec(
      'gh',
      [
        'run',
        'watch',
        String(run.id),
        '--repo',
        `github.com/${repo.full_name}`,
        '--interval',
        '10',
        '--exit-status',
      ],
      {
        windowsHide: true,
        timeout: 40 * 60_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    ).then(
      () => true,
      () => false,
    );
    if (!status)
      throw Error(
        `The verification workflow did not succeed. Inspect ${run.html_url} and ${issue.html_url}.`,
      );
    const comments = await gh(
      `${issuesRoute}/${issue.number}/comments?since=${encodeURIComponent(run.created_at)}&per_page=100`,
    );
    const report = comments.find(
      ({ body, user: author }) =>
        author.type === 'Bot' &&
        body.startsWith('## Bug RCA\n') &&
        body.endsWith(`<!-- bug-rca-actions-run:${run.id} -->`),
    );
    if (!report)
      throw Error(
        `GitHub ran the workflow but did not post the RCA report. Check ${issue.html_url}.`,
      );
    if (
      (await currentFields()).some(
        ({ issue_field_id }) => issue_field_id === field.id,
      )
    )
      throw Error(`The runner did not clear Run RCA on ${issue.html_url}.`);
    if (
      (await issueRuns(repo.full_name, issue.number)).some(
        ({ id }) => id !== run.id && !previousIds.has(id),
      )
    )
      throw Error('GitHub registered an unexpected extra verification run.');
    const saved = JSON.parse((await store.read(key)).bytes);
    if (previous.revision === saved.revision || saved.lease || !saved.auth)
      throw Error(
        'The runner did not return usable login state to the credential store.',
      );
    if (attempt === 0) {
      refreshed = wasRefreshed(previous.auth, saved.auth);
      if (verifyRefresh && !refreshed)
        throw Error(
          'The runner reused the managed login, but Codex did not refresh it during this verification.',
        );
    }
    previous = saved;
    runs.push(run.html_url);
  }
  console.log('Codex sign-in, Issue reply and credential write-back verified.');
  console.log(`Private verification Issue · ${issue.html_url}`);
  console.log(
    JSON.stringify({
      runner: 'github-hosted',
      verifiedJobs: runs.length,
      issueReplies: runs.length,
      refreshed,
      crossJobReuse: runs.length === 2,
    }),
  );
}

export async function install() {
  const { values } = parseArgs({
    options: {
      repo: { type: 'string' },
      connect: { type: 'boolean' },
      'source-checkout': { type: 'boolean' },
      'source-bundle': { type: 'string' },
      'refresh-workflow': { type: 'boolean' },
      'verify-refresh': { type: 'boolean' },
      'verify-issue': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      'node github-action/setup/install.mjs [--repo OWNER/REPO] [--connect] [--source-checkout | --source-bundle FILE] [--verify-issue NUMBER] [--verify-refresh | --refresh-workflow]',
    );
    return;
  }
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const user = await gh('user');
    const name = (
      values.repo ?? (await chooseRepository(prompt, values.connect))
    ).trim();
    if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(name) || /\/\.{1,2}$/.test(name))
      throw Error('Choose an OWNER/REPO repository.');
    const repo = await gh(`repos/${name}`);
    if (!repositoryEligible(repo))
      throw Error(
        'Choose a private, non-fork GitHub.com repository with Issues enabled.',
      );
    const issueNumber = values['verify-issue'];
    if (
      issueNumber !== undefined &&
      (!/^\d+$/.test(issueNumber) ||
        !Number.isSafeInteger(Number(issueNumber)) ||
        Number(issueNumber) < 1)
    )
      throw Error('Set --verify-issue to the number of an open Issue.');
    const workflowEndpoint = `repos/${repo.full_name}/contents/${workflowFile}`;
    const current = await missing(() => gh(workflowEndpoint), /HTTP 404/);
    const previous =
      current && Buffer.from(current.content, 'base64').toString();
    if (
      previous &&
      !previous.startsWith(
        '# Managed by the Bug RCA Codex subscription setup wizard.\n',
      )
    )
      throw Error(
        'An existing workflow owns the installation path. Choose a different private repository.',
      );
    if (values.connect && !previous)
      throw Error(
        'Ask the repository administrator to install the subscription workflow first.',
      );
    if (!values.connect && !repo.permissions?.admin)
      throw Error(
        'A repository administrator must install the workflow. Use --connect after installation.',
      );
    const acceptance = values['source-checkout'] || values['source-bundle'];
    if (values['source-checkout'] && values['source-bundle'])
      throw Error('Choose one source for private acceptance.');
    if (values.connect && acceptance)
      throw Error(
        'Install the private acceptance workflow before connecting additional accounts.',
      );
    if (values['verify-refresh'] && !acceptance)
      throw Error(
        'Use --verify-refresh only in a dedicated private acceptance repository.',
      );
    if (
      values['refresh-workflow'] &&
      (!previous || !values['source-bundle'] || values['verify-refresh'])
    )
      throw Error(
        'Refreshing a workflow requires its existing private installation and a source bundle.',
      );
    if (!values.connect && !acceptance)
      throw Error('Use --source-checkout or --source-bundle to install the private acceptance workflow.');
    console.log(`GitHub user: ${user.login}. Repository: ${repo.full_name}.`);
    console.log(
      values.connect
        ? 'Connect this GitHub user’s Codex login and open a private verification Issue.'
        : 'Install the workflow, configure Run RCA and provision the private GitHub login store.',
    );
    const existingRelease = Number(
      /^ +subscription-release: '(\d+)'$/m.exec(previous ?? '')?.[1],
    );
    const existingField = {
      id: Number(
        /^ +subscription-field-id: '(\d+)'$/m.exec(previous ?? '')?.[1],
      ),
      optionId: Number(
        /^ +subscription-option-id: '(\d+)'$/m.exec(previous ?? '')?.[1],
      ),
    };
    if (
      values.connect &&
      (!existingRelease || !existingField.id || !existingField.optionId)
    )
      throw Error(
        'Ask the repository administrator to install the Issue field subscription workflow first.',
      );
    let field = existingField;
    if (!values.connect) {
      await ensureGitHubScopes(user.id, [
        'workflow',
        repo.owner.type === 'Organization' ? 'admin:org' : 'user',
      ]);
      const beforeConfig = await gh(`repos/${repo.full_name}`);
      if (
        !repositoryEligible(beforeConfig) ||
        beforeConfig.id !== repo.id ||
        beforeConfig.default_branch !== repo.default_branch
      )
        throw Error(
          'The repository changed during workflow authorization. Reopen setup to verify the target.',
        );
      field = await ensureIssueField(gh, beforeConfig, user);
      await ensureStateBranch(repo.full_name);
    }
    const releaseId = await ensureDraftRelease(repo, existingRelease);
    if (!values.connect) {
      const sourceBundle =
        values['source-bundle'] &&
        (await publishSourceBundle(
          repo.full_name,
          releaseId,
          values['source-bundle'],
        ));
      const content = renderWorkflow({
        releaseId,
        field,
        sourceBundle,
      });
      if (content !== previous)
        await gh(workflowEndpoint, 'PUT', {
          message: 'Configure Bug RCA Codex subscription',
          branch: repo.default_branch,
          content: Buffer.from(content).toString('base64'),
          ...(current ? { sha: current.sha } : {}),
        });
    }
    if (!values.connect && field.id !== existingField.id) {
      console.log(
        `In GitHub’s owner settings, open Planning → Issue fields → ${rcaFieldName}. ${issueFieldSettings(repo)}`,
      );
      console.log(
        'Under Pin to types, select Issues without a type and any issue types used in this repository, then save.',
      );
      if (!values['refresh-workflow'])
        await prompt.question('Press Enter once the field is pinned. ');
    }
    prompt.close();
    if (values['refresh-workflow']) {
      console.log(
        'Private verification workflow updated. Select Codex in the Run RCA Issue field to verify the existing login.',
      );
      return;
    }
    const key = randomBytes(32).toString('base64url');
    const { stdout } = await exec(
      'gh',
      ['auth', 'token', '--hostname', 'github.com'],
      { timeout: 15_000, windowsHide: true },
    );
    const store = createGitHubStore({
      repo: repo.full_name,
      releaseId,
      key,
      token: stdout.trim(),
    });
    const latest = await gh(`repos/${repo.full_name}`);
    if (!repositoryEligible(latest) || latest.id !== repo.id)
      throw Error('The repository became ineligible during setup.');
    const { lease } = JSON.parse(
      (
        await store.read(subscriptionKey(repo.id, user.id), {
          metadataOnly: true,
        })
      )?.bytes ?? '{}',
    );
    if (lease?.expires > Date.now())
      throw Error(
        'A runner is using this login. Wait for it to finish and reopen setup.',
      );
    const auth = await browserLogin(values['verify-refresh']);
    const beforeSeed = await gh(`repos/${repo.full_name}`);
    if (!repositoryEligible(beforeSeed) || beforeSeed.id !== repo.id)
      throw Error('The repository became ineligible during Codex sign-in.');
    await seedSubscription(store, repo.id, user.id, auth, {
      installKey: () => setKey(repo.full_name, user.id, key),
    });
    await verify(
      repo,
      store,
      user,
      field,
      values['verify-refresh'],
      issueNumber,
    );
  } finally {
    prompt.close();
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  install().catch((error) => {
    // CLI/API command errors can contain their arguments or private responses.
    console.error(
      error.cmd || error.code === 'ENOENT'
        ? 'Setup command failed. Check the GitHub CLI workflow scope and access to repository Actions secrets.'
        : error.message,
    );
    process.exitCode = 1;
  });
}
