import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { main } from './main.mjs';
import { formatSubscriptionComment } from './comment-formatter.mjs';
import { issueFinding } from './issue-finding.mjs';
import { loadCore } from './main.mjs';
import { ensureIssueField } from '../setup/issue-field.mjs';
import {
  managedAuth,
  seedSubscription,
  subscriptionKey,
  useSubscription,
} from './subscription-store.mjs';
import { renderWorkflow } from '../setup/workflow.mjs';
import {
  createGitHubStore,
  stateBranch,
  stateReleaseTag,
} from './github-subscription-store.mjs';

const repoId = 12;
const userId = 34;
const configuredField = { id: 101, optionId: 102 };
const key = subscriptionKey(repoId, userId);

function auth(name, subject = 'user-rca', account = 'account-test') {
  return JSON.stringify({
    auth_mode: 'chatgpt',
    last_refresh: '2026-12-05T00:00:00Z',
    tokens: {
      account_id: account,
      access_token: `fixture-access-${name}`,
      refresh_token: `fixture-refresh-${name}`,
      id_token: `fixture.${Buffer.from(JSON.stringify({ sub: subject })).toString('base64url')}.signature`,
    },
  });
}

function backend() {
  const states = new Map();
  let revision = 0;
  return {
    read: async (object) => states.get(object),
    write: async (object, state, match) => {
      if (states.get(object)?.etag !== match) return undefined;
      const etag = String(++revision);
      states.set(object, { etag, bytes: JSON.stringify(state) });
      return etag;
    },
  };
}

test('a refresh is persisted on failure and the next job restores that revision', async () => {
  const store = backend();
  await seedSubscription(store, repoId, userId, auth('initial'));
  await assert.rejects(
    useSubscription(store, repoId, userId, (_raw, receive) => {
      receive(auth('rotated'));
      throw Error('fixture stopped after refresh');
    }),
    /fixture stopped/,
  );
  const next = await useSubscription(store, repoId, userId, (raw, receive) => {
    assert.equal(
      managedAuth(raw).tokens.refresh_token,
      'fixture-refresh-rotated',
    );
    receive(raw);
    return 'completed';
  });
  assert.deepEqual(next, { result: 'completed', refreshed: false });
});

test('same-user jobs and reseeds cannot race while other bindings stay independent', async () => {
  const store = backend();
  await seedSubscription(store, repoId, userId, auth('first'));
  await seedSubscription(
    store,
    repoId,
    userId + 1,
    auth('other', 'other-user'),
  );
  let release;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  let acquired;
  const ready = new Promise((resolve) => {
    acquired = resolve;
  });
  const running = useSubscription(
    store,
    repoId,
    userId,
    async (raw, receive) => {
      acquired();
      await wait;
      receive(raw);
    },
  );
  await ready;
  await assert.rejects(
    useSubscription(store, repoId, userId, () => assert.fail()),
    { code: 'busy' },
  );
  await assert.rejects(
    seedSubscription(store, repoId, userId, auth('reseed')),
    { code: 'busy' },
  );
  await useSubscription(store, repoId, userId + 1, (raw, receive) => {
    assert.match(raw, /fixture-refresh-other/);
    receive(raw);
  });
  release();
  await running;
});

test('missing, misbound and abandoned login state never reaches Codex', async () => {
  const store = backend();
  await assert.rejects(
    useSubscription(store, repoId, userId, () => assert.fail()),
    { code: 'login' },
  );
  await store.write(key, {
    version: 1,
    repoId,
    userId: userId + 1,
    auth: managedAuth(auth('wrong')),
  });
  await assert.rejects(
    useSubscription(store, repoId, userId, () => assert.fail()),
    { code: 'identity' },
  );
  await store.write(
    key,
    {
      version: 1,
      repoId,
      userId,
      lease: { expires: 1 },
      auth: managedAuth(auth('old')),
    },
    (await store.read(key)).etag,
  );
  await assert.rejects(
    useSubscription(store, repoId, userId, () => assert.fail()),
    { code: 'login' },
  );
  await seedSubscription(store, repoId, userId, auth('reconnected'));
  const run = await useSubscription(store, repoId, userId, (_raw, receive) =>
    receive(auth('wrong', 'another-user')),
  ).catch((error) => error);
  assert.equal(run.code, 'identity');
  assert.equal(JSON.parse((await store.read(key)).bytes).auth, undefined);
});

test('successful conditional write-back is reconciled after a lost response', async () => {
  const store = backend();
  await seedSubscription(store, repoId, userId, auth('initial'));
  const write = store.write;
  store.write = async (...args) => {
    const result = await write(...args);
    return args[1].lease ? result : undefined;
  };
  assert.equal(
    (
      await useSubscription(store, repoId, userId, (_, receive) =>
        receive(auth('rotated')),
      )
    ).refreshed,
    true,
  );
});

async function actionFixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bug-rca-subscription-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init', '-b', 'main');
  await writeFile(
    path.join(dir, 'fixture-source.cjs'),
    'module.exports = (value) => value;\n',
  );
  git('add', 'fixture-source.cjs');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-m',
    'fixture',
  );
  const actor = { id: userId, type: 'User', login: 'fixture-owner' };
  const repository = {
    id: repoId,
    default_branch: 'main',
    full_name: 'fixture-owner/test',
    private: true,
    visibility: 'private',
    fork: false,
  };
  const event = {
    repository,
    sender: actor,
    action: 'field_added',
    issue: {
      title: 'Example',
      body: 'A failing check',
      number: 1,
      user: { id: 999 },
    },
    issue_field: {
      id: configuredField.id,
      name: 'Run RCA',
      field_type: 'single_select',
    },
    issue_field_value: {
      id: 103,
      value_id: configuredField.optionId,
      option: { id: configuredField.optionId, name: 'Codex' },
    },
  };
  const env = {
    GITHUB_EVENT_NAME: 'issues',
    GITHUB_EVENT_PATH: path.join(dir, 'event.json'),
    GITHUB_WORKSPACE: dir,
    GITHUB_REPOSITORY: repository.full_name,
    GITHUB_REPOSITORY_ID: String(repoId),
    GITHUB_REF: 'refs/heads/main',
    GITHUB_ACTOR_ID: String(userId),
    GITHUB_ACTOR: actor.login,
    GITHUB_TRIGGERING_ACTOR: actor.login,
    GITHUB_SHA: git('rev-parse', 'HEAD'),
    GITHUB_WORKFLOW_SHA: 'a'.repeat(40),
    GITHUB_WORKFLOW_REF: `${repository.full_name}/.github/workflows/bug-rca-subscription.yml@refs/heads/main`,
    GITHUB_RUN_ID: '456',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_API_URL: 'https://api.github.com',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_OS: 'Linux',
    RUNNER_TEMP: dir,
    INPUT_AUTH_MODE: 'codex-subscription',
    INPUT_AGENT: 'codex',
    INPUT_SANDBOX_IMAGE: 'bug-rca-fixture:local',
    INPUT_SUBSCRIPTION_FIELD_ID: String(configuredField.id),
    INPUT_SUBSCRIPTION_OPTION_ID: String(configuredField.optionId),
    INPUT_GITHUB_TOKEN: 'fixture-github-token',
    INPUT_UPLOAD_ARTIFACTS: 'true',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
  };
  const materialize = () =>
    writeFile(env.GITHUB_EVENT_PATH, JSON.stringify(event));
  return { env, event, repository, materialize };
}

test('subscription gate rejects public events and reruns by a different GitHub user before I/O', async (t) => {
  const { event, env, materialize } = await actionFixture(t);
  const dependencies = {
    fetchImpl: () => assert.fail('GitHub fetch'),
    subscriptionStore: { read: () => assert.fail('GitHub store read') },
  };
  event.repository.private = false;
  await materialize();
  await assert.rejects(main(env, dependencies), { code: 'scope' });
  event.repository.private = true;
  await materialize();
  await assert.rejects(
    main({ ...env, GITHUB_TRIGGERING_ACTOR: 'wrong-user' }, dependencies),
    { code: 'identity' },
  );
  await assert.rejects(
    main(env, {
      ...dependencies,
      fetchImpl: async () =>
        Response.json({ ...event.repository, visibility: 'public' }),
    }),
    { code: 'scope' },
  );
  await assert.rejects(
    main(env, {
      ...dependencies,
      fetchImpl: async (url) =>
        url.pathname.endsWith('/permission')
          ? Response.json({ permission: 'none', user: event.sender })
          : Response.json(event.repository),
    }),
    { code: 'identity' },
  );
});

test('subscription ignores other fields, repeat updates, options and pull requests', async (t) => {
  const { event, env, materialize } = await actionFixture(t);
  const original = structuredClone(event);
  for (const change of [
    () => {
      event.action = 'field_removed';
    },
    () => {
      event.issue_field.id++;
    },
    () => {
      event.issue_field.field_type = 'text';
    },
    () => {
      event.issue_field_value.value_id++;
    },
    () => {
      delete event.issue_field_value.id;
    },
    () => {
      event.issue_field_value.option.name = 'Other';
    },
    () => {
      event.changes = { issue_field_value: { from: event.issue_field_value } };
    },
    () => {
      event.issue.pull_request = {};
    },
  ]) {
    change();
    await materialize();
    const result = await main(env, {
      fetchImpl: () => assert.fail('Unexpected GitHub request'),
    });
    assert.equal(result.skipped, true);
    delete event.changes;
    Object.assign(event, structuredClone(original));
  }
  event.comment = {
    body: '/rca',
    user: event.sender,
    author_association: 'OWNER',
  };
  await materialize();
  await assert.rejects(
    main(
      { ...env, GITHUB_EVENT_NAME: 'issue_comment' },
      { fetchImpl: () => assert.fail() },
    ),
    { code: 'scope' },
  );
});

test('a private Issue field selection clears, refreshes state, and posts one reply per selection', async (t) => {
  const { env, event, materialize, repository } = await actionFixture(t);
  await materialize();
  const store = backend();
  await seedSubscription(store, repoId, userId, auth('initial'));
  const replies = [];
  const claims = new Set();
  let cleared = 0;
  let selected = true;
  const fetchImpl = async (url, request) => {
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(request.redirect, 'error');
    if (url.pathname.includes('/contents/requests/')) {
      if (request.method === 'PUT') {
        assert.equal(JSON.parse(request.body).branch, stateBranch);
        if (claims.has(url.pathname))
          return new Response(null, { status: 422 });
        claims.add(url.pathname);
        return new Response(null, { status: 201 });
      }
      assert.equal(url.searchParams.get('ref'), stateBranch);
      return Response.json({});
    }
    if (url.pathname.endsWith('/issue-field-values')) {
      assert.equal(request.headers['x-github-api-version'], '2026-03-10');
      return Response.json(
        selected
          ? [
              {
                issue_field_id: configuredField.id,
                data_type: 'single_select',
                single_select_option: { id: configuredField.optionId },
              },
            ]
          : [],
      );
    }
    if (request.method === 'DELETE') {
      assert.equal(
        url.pathname,
        '/repos/fixture-owner/test/issues/1/issue-field-values/101',
      );
      selected = false;
      cleared++;
      return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith('/permission')) {
      assert.match(url.pathname, /collaborators\/fixture-owner\/permission$/);
      return Response.json({ permission: 'admin', user: { id: userId } });
    }
    if (request.method === 'GET') return Response.json(repository);
    replies.push(JSON.parse(request.body).body);
    return new Response(null, { status: 201 });
  };
  const runId = '12345678-1234-4123-8123-123456789abc';
  const rawReport = [
    '## ACP Session Handoffs',
    'No space left on device',
    '[Internal archive](/workspace/internal/execution-receipts.md)',
    'Incorrect entry: packages/coverage/runner.cjs',
    'fixture-refresh-rotated',
  ].join('\n');
  const core = {
    createAnalyzer: ({ config, codexSubscription, archiveRoot }) => ({
      analyze: async (analysis) => {
        assert.equal(selected, false);
        assert.equal(config.BUG_RCA_OPENAI_API_KEY, undefined);
        assert.equal(analysis.bugSnapshot.bugId, 'fixture-owner/test#1');
        assert.match(
          analysis.bugSnapshot.descriptionText,
          /issues\.field_added in \.github\/workflows\/bug-rca-subscription\.yml/,
        );
        assert.match(
          analysis.bugSnapshot.descriptionText,
          /result callback is a GitHub Issue comment/,
        );
        assert.match(
          analysis.bugSnapshot.descriptionText,
          /Issue description:\nA failing check$/,
        );
        codexSubscription.receiveAuth(auth('rotated'));
        const evidenceDir = path.join(archiveRoot, runId, 'evidence');
        await mkdir(evidenceDir, { recursive: true });
        await writeFile(path.join(evidenceDir, 'report.md'), rawReport);
        return {
          id: runId,
          status: 'success',
          result: {
            verificationStatus: 'pending_review',
            reportText: rawReport,
          },
        };
      },
    }),
  };
  const run = await main(env, { fetchImpl, subscriptionStore: store, core });
  assert.equal(run['credential-refreshed'], true);
  assert.equal(run['should-upload-artifacts'], false);
  assert.match(
    replies[0],
    /### Workflow result\n\nThe Bug RCA Action completed the Codex analysis\./,
  );
  assert.match(replies[0], /### Defect conclusion\n\nPending review\./);
  assert.match(replies[0], /### Key evidence/);
  assert.match(
    replies[0],
    /https:\/\/github\.com\/fixture-owner\/test\/actions\/runs\/456/,
  );
  assert.match(
    replies[0],
    /https:\/\/github\.com\/fixture-owner\/test\/blob\/a{40}\/\.github\/workflows\/bug-rca-subscription\.yml/,
  );
  assert.match(replies[0], /Bug RCA Action \(Codex subscription\)/);
  assert.match(replies[0], /Action cleared the Codex selection/);
  assert.doesNotMatch(
    replies[0],
    /ACP Session Handoffs|No space left|\/workspace\/|coverage\/runner\.cjs|fixture-refresh/,
  );
  assert.match(replies[0], /<!-- bug-rca-actions-run:456 -->$/);
  assert.doesNotMatch(
    await readFile(env.GITHUB_STEP_SUMMARY, 'utf8'),
    /ACP Session Handoffs|No space left|\/workspace\/|fixture-refresh/,
  );
  assert.equal(await readFile(run['report-path'], 'utf8'), rawReport);
  assert.equal(
    JSON.parse((await store.read(key)).bytes).auth.tokens.refresh_token,
    'fixture-refresh-rotated',
  );
  const dependencies = { fetchImpl, subscriptionStore: store, core };
  assert.equal((await main(env, dependencies)).skipped, true);
  event.action = 'field_removed';
  await materialize();
  assert.equal(
    (await main(env, { fetchImpl: () => assert.fail() })).skipped,
    true,
  );
  event.action = 'field_added';
  event.issue_field_value.id++;
  selected = true;
  await materialize();
  assert.equal((await main(env, dependencies))['credential-refreshed'], false);
  assert.equal(cleared, 2);
  assert.equal(replies.length, 2);

  event.issue_field_value.id++;
  selected = true;
  await materialize();
  await assert.rejects(
    main(env, {
      fetchImpl,
      subscriptionStore: backend(),
      core: {
        createAnalyzer: () =>
          assert.fail('Investigation without a bound login'),
      },
    }),
    { code: 'login' },
  );
  assert.equal(selected, false);
  assert.match(replies[2], /sign in|connect|setup/i);

  event.issue_field_value.id++;
  selected = true;
  await materialize();
  let repositoryReads = 0;
  await assert.rejects(
    main(env, {
      core,
      subscriptionStore: store,
      fetchImpl: (url, request) => {
        assert.notEqual(request.method, 'POST');
        if (
          url.pathname.endsWith('/permission') ||
          url.pathname.includes('/issue-field-values') ||
          url.pathname.includes('/contents/requests/')
        )
          return fetchImpl(url, request);
        return Response.json(
          ++repositoryReads === 1
            ? repository
            : { ...repository, visibility: 'public' },
        );
      },
    }),
    { code: 'scope' },
  );
});

test('a compact finding binds to workflow or host-recorded evidence and the checked-out commit', async (t) => {
  const { env } = await actionFixture(t);
  const repository = { repoKey: 'test', baseSha: env.GITHUB_SHA };
  const event = { repo: env.GITHUB_REPOSITORY, issueNumber: 1 };
  const file = path.join(env.RUNNER_TEMP, 'reproduction.json');
  const { readWorkflowReproduction } = await loadCore();
  const receiptBinding = {
    repo: event.repo, issue: event.issueNumber, commit: repository.baseSha,
    runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
  };
  const receipt = {
    version: 2,
    status: 'observed',
    exitCode: 0,
    repo: event.repo,
    issue: 1,
    commit: repository.baseSha,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    input: 'fixture --scenario missing',
    expected: { exitCode: 1 },
    actual: { exitCode: 0 },
    comparison: { exitCode: 1 },
  };
  await writeFile(file, JSON.stringify(receipt));
  const workflow = await readWorkflowReproduction(
    file,
    env.RUNNER_TEMP,
    receiptBinding,
  );
  await assert.rejects(
    readWorkflowReproduction(
      file,
      env.RUNNER_TEMP,
      { ...receiptBinding, attempt: '2' },
    ),
    /bound to this Issue/,
  );
  const candidate = {
    receipt: 'workflow',
    cause: 'The dispatcher ignores the unsupported argument.',
    sources: [{ file: 'fixture-source.cjs', startLine: 1, endLine: 1 }],
  };
  const handoff = (title, value) =>
    `\n### ${title}\n\n    \`\`\`bug-rca-finding\n    ${JSON.stringify(value)}\n    \`\`\`\n`;
  const bogusWorker = handoff('Worker Session Handoff', {
    ...candidate,
    cause: 'Do not publish this.',
  });
  const workspace = env.GITHUB_WORKSPACE;
  const finding = issueFinding(
    handoff('Entry Session Review', candidate) + bogusWorker,
    repository,
    workspace,
    workflow,
  );
  assert.deepEqual(finding.cause, {
    text: candidate.cause,
    sources: candidate.sources,
    baseSha: repository.baseSha,
  });
  const reply = formatSubscriptionComment({
    repo: event.repo,
    env,
    run: { status: 'success' },
    finding,
    selectionCleared: true,
  });
  assert.match(
    reply,
    /\*\*Root cause:\*\* The dispatcher ignores the unsupported argument/,
  );
  assert.ok(
    reply.includes(`/blob/${repository.baseSha}/fixture-source.cjs#L1`),
  );
  assert.match(
    reply,
    /Expected: <code>exitCode=1<\/code>\n- Observed: <code>exitCode=0<\/code>/,
  );
  assert.doesNotMatch(reply, /bug-rca-finding|Do not publish this/);
  const secret = 'fixture_token.example';
  const redacted = formatSubscriptionComment({
    repo: event.repo,
    env,
    run: { status: 'success' },
    finding: {
      cause: { ...finding.cause, text: `Unexpected text ${secret}` },
      reproduction: {
        ...workflow,
        actual: { ...workflow.actual, extra: secret },
      },
    },
    secrets: [secret],
  });
  assert.doesNotMatch(redacted, /fixture(?:_|&#95;)token/);
  assert.equal([...redacted.matchAll(/REDACTED/g)].length, 2);
  assert.equal(
    issueFinding(bogusWorker, repository, workspace, workflow).cause,
    undefined,
  );
  const intervention = {
    file: 'fixture-source.cjs',
    line: 1,
    before: 'module.exports = (value) => value;',
    after: 'module.exports = (value) => value ?? false;',
    actual: { exitCode: 1 },
  };
  await writeFile(file, JSON.stringify({ ...receipt, intervention }));
  const compared = await readWorkflowReproduction(
    file,
    env.RUNNER_TEMP,
    receiptBinding,
  );
  const inferred = issueFinding(
    bogusWorker,
    repository,
    workspace,
    compared,
  ).cause;
  assert.match(inferred.text, /omits \?\? false/);
  assert.deepEqual(inferred.sources, candidate.sources);
  assert.equal(
    issueFinding('', repository, workspace, {
      ...compared,
      intervention: { ...intervention, before: 'unmatched Git text' },
    }).cause,
    undefined,
  );
  await writeFile(
    file,
    JSON.stringify({
      ...receipt,
      intervention: { ...intervention, actual: { exitCode: 0 } },
    }),
  );
  await assert.rejects(
    readWorkflowReproduction(file, env.RUNNER_TEMP, receiptBinding),
    /Invalid workflow reproduction receipt/,
  );
  for (const source of [
    { file: '../fixture-source.cjs', startLine: 1, endLine: 1 },
    { file: 'fixture-source.cjs', startLine: 900, endLine: 900 },
  ]) {
    assert.equal(
      issueFinding(
        handoff('Entry Session Review', { ...candidate, sources: [source] }),
        repository,
        workspace,
        workflow,
      ).cause,
      undefined,
    );
  }
  const id = 'check-12345678-1234-4123-8123-123456789abc';
  const observed = { input: receipt.input, expected: receipt.expected, actual: receipt.actual };
  const binding = {
    receipt: id,
    receiptSha256: 'a'.repeat(64),
    exitCode: 0,
    sourceVersions: [repository],
  };
  const report =
    `\n## Execution Observations\n\n    ${JSON.stringify(binding)}\n    ${JSON.stringify(observed)}\n\n## ACP Session Handoffs\n` +
    handoff('Entry Session Review', { ...candidate, receipt: id });
  assert.deepEqual(issueFinding(report, repository, workspace).reproduction, {
    ...observed,
    exitCode: 0,
    origin: 'analysis',
  });
  assert.equal(
    issueFinding(
      report.replace('## Execution Observations', '## Forged Observations'),
      repository,
      workspace,
    ).cause,
    undefined,
  );
});

test('wizard output pins the source commit and configures the private hosted per-user queue', () => {
  const text = renderWorkflow({
    releaseId: 42,
    field: configuredField,
  });
  assert.match(text, /ref: \$\{\{ github.sha \}\}/);
  assert.match(
    text,
    /group: bug-rca-codex-\$\{\{ github.event.sender.id \}\}\n      queue: max/,
  );
  assert.match(text, /runs-on: ubuntu-latest/);
  assert.match(text, /BUG_RCA_SANDBOX_CPUS: '2'/);
  assert.match(text, /auth-mode: codex-subscription/);
  assert.match(text, /subscription-release: '42'/);
  assert.match(
    text,
    /secrets\[format\('BUG_RCA_CODEX_KEY_\{0\}', github.event.sender.id\)\]/,
  );
  assert.match(text, /issues:\n    types: \[field_added\]/);
  assert.match(text, /subscription-field-id: '101'/);
  assert.match(text, /subscription-option-id: '102'/);
  assert.doesNotMatch(text, /field_removed|issue_comment/);
  assert.match(text, /contents: write/);
  assert.doesNotMatch(text, /AWS|id-token/);
  const bundled = renderWorkflow({
    releaseId: 42,
    field: configuredField,
    sourceBundle: { id: 123, sha: 'a'.repeat(64) },
  });
  assert.match(bundled, /RCA_SOURCE_ASSET: '123'/);
  assert.match(bundled, /sha256sum --check/);
  assert.match(
    bundled,
    /profile bug-rca-codex flags=\(unconfined\) \{\n\s+userns,/,
  );
  assert.match(bundled, /--build-arg RCA_INSTALL_CHROMIUM=0/);
  assert.match(text, /uses: \.\/\n/);
  assert.match(bundled, /uses: \.\/\.bug-rca-acceptance\n/);
  assert.doesNotMatch(bundled, /core-package-path|npm\s+ci/);
});

test('wizard creates a restricted personal Issue field and reuses a matching organization field', async () => {
  const field = {
    id: configuredField.id,
    data_type: 'single_select',
    visibility: 'restricted',
    name: 'Run RCA',
    options: [{ id: configuredField.optionId, name: 'Codex' }],
  };
  let created = 0;
  const createPersonal = async (route, method, body, version) => {
    assert.equal(route, 'user/issue-fields');
    assert.equal(version, '2026-03-10');
    if (!method) return [];
    assert.equal(method, 'POST');
    assert.equal(body.visibility, 'restricted');
    assert.equal(body.data_type, 'single_select');
    assert.equal(body.name, field.name);
    assert.deepEqual(
      body.options.map(({ name }) => name),
      ['Codex'],
    );
    created++;
    return field;
  };
  assert.deepEqual(
    await ensureIssueField(
      createPersonal,
      { owner: { type: 'User', id: 8 } },
      { id: 8 },
    ),
    configuredField,
  );
  assert.equal(created, 1);
  const repo = { owner: { type: 'Organization', login: 'fixture' } };
  assert.deepEqual(
    await ensureIssueField(
      async (route, method) => {
        assert.equal(route, 'orgs/fixture/issue-fields');
        assert.equal(method, undefined);
        return [field];
      },
      repo,
      { id: 8 },
    ),
    configuredField,
  );
  await assert.rejects(
    ensureIssueField(async () => [{ ...field, visibility: 'all' }], repo, {
      id: 8,
    }),
    /must be a restricted single-select/,
  );
});

function gitHubStoreFixture() {
  const repo = 'fixture-owner/test';
  const releaseId = 42;
  const assets = new Map();
  const files = new Map();
  let assetId = 100;
  let draft = true;
  let loseResponse = false;
  const token = 'fixture-token';
  const origin = 'https://release-assets.githubusercontent.com';
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({
      origin: url.origin,
      method: options.method,
      path: url.pathname,
    });
    if (url.origin === origin) {
      assert.equal(options.headers?.authorization, undefined);
      const asset = assets.get(Number(url.pathname.split('/').at(-1)));
      return new Response(asset?.bytes, { status: asset ? 200 : 404 });
    }
    assert.equal(options.headers.authorization, `Bearer ${token}`);
    assert.ok(
      ['https://api.github.com', 'https://uploads.github.com'].includes(
        url.origin,
      ),
    );
    const route = url.pathname.slice(`/repos/${repo}`.length);
    if (url.origin === 'https://uploads.github.com') {
      assert.equal(route, `/releases/${releaseId}/assets`);
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['content-type'], 'application/octet-stream');
      const id = assetId++;
      const name = url.searchParams.get('name');
      assert.doesNotMatch(
        options.body.toString('utf8'),
        /fixture-refresh|fixture-access/,
      );
      assets.set(id, { name, bytes: options.body });
      return Response.json({ id, name }, { status: 201 });
    }
    if (route === `/releases/${releaseId}`)
      return Response.json({ id: releaseId, tag_name: stateReleaseTag, draft });
    if (route.startsWith('/releases/assets/')) {
      const id = Number(route.split('/').at(-1));
      if (options.method === 'DELETE') {
        assets.delete(id);
        return new Response(null, { status: 204 });
      }
      assert.equal(options.redirect, 'manual');
      return new Response(null, {
        status: 302,
        headers: { location: `${origin}/${id}` },
      });
    }
    assert.match(route, /^\/contents\/codex\/\d+\/\d+\.json$/);
    const current = files.get(route);
    if (options.method === 'GET') {
      assert.equal(url.searchParams.get('ref'), stateBranch);
      return current
        ? Response.json(current)
        : new Response(null, { status: 404 });
    }
    const { sha, branch, content } = JSON.parse(options.body);
    assert.equal(branch, stateBranch);
    if (current?.sha !== sha) return new Response(null, { status: 409 });
    const next = {
      sha: createHash('sha1').update(content).digest('hex'),
      content,
    };
    const metadata = JSON.parse(
      Buffer.from(content, 'base64').toString('utf8'),
    );
    assert.equal(metadata.auth, undefined);
    assert.doesNotMatch(
      JSON.stringify(metadata),
      /fixture-refresh|fixture-access/,
    );
    files.set(route, next);
    if (loseResponse) {
      loseResponse = false;
      throw Error('fixture dropped response');
    }
    return Response.json({ content: next });
  };
  const store = (key = Buffer.alloc(32, 1).toString('base64url')) =>
    createGitHubStore({
      repo,
      token,
      releaseId,
      key,
      fetchImpl,
    });
  return {
    store,
    assets,
    requests,
    publish() {
      draft = false;
    },
    dropNextWriteResponse() {
      loseResponse = true;
    },
  };
}

test('GitHub storage commits metadata, replaces encrypted assets, and restores refresh across jobs', async () => {
  const { store, assets, requests, dropNextWriteResponse } =
    gitHubStoreFixture();
  const wizard = store();
  await seedSubscription(wizard, repoId, userId, auth('initial'), {
    installKey: async () => {
      await assert.rejects(
        useSubscription(store(), repoId, userId, () => assert.fail()),
        { code: 'busy' },
      );
    },
  });
  const first = await useSubscription(store(), repoId, userId, (_, receive) => {
    dropNextWriteResponse();
    receive(auth('rotated'));
  });
  assert.equal(first.refreshed, true);
  await useSubscription(store(), repoId, userId, (raw, receive) => {
    assert.equal(
      managedAuth(raw).tokens.refresh_token,
      'fixture-refresh-rotated',
    );
    receive(raw);
  });
  assert.equal(assets.size, 1);
  assert.ok(
    requests.some(
      ({ origin, method }) =>
        origin.startsWith('https://release-assets') && !method,
    ),
  );
});

test('GitHub storage rejects old keys, stale updates and published credential releases', async () => {
  const { store, assets, publish } = gitHubStoreFixture();
  await seedSubscription(store(), repoId, userId, auth('initial'));
  const stale = await store().read(key);
  const replacementKey = Buffer.alloc(32, 2).toString('base64url');
  await seedSubscription(
    store(replacementKey),
    repoId,
    userId,
    auth('reconnected'),
    { installKey: async () => {} },
  );
  assert.equal(
    await store().write(key, JSON.parse(stale.bytes), stale.etag),
    undefined,
  );
  await assert.rejects(
    useSubscription(store(), repoId, userId, () => assert.fail()),
    { code: 'login' },
  );
  assert.match(
    (await store(replacementKey).read(key)).bytes,
    /fixture-refresh-reconnected/,
  );
  assert.equal(assets.size, 1);
  publish();
  await assert.rejects(store().read(key), { code: 'storage' });
});

test('subscription failure comments show actionable hints for known stop reasons without echoing unknown values', () => {
  const base = {
    repo: 'acme/private-app',
    env: { GITHUB_RUN_ID: '77' },
    selectionCleared: true,
    credentialRefreshed: false,
    secrets: [],
  };
  const interrupted = formatSubscriptionComment({
    ...base,
    run: { status: 'failed', stopReason: 'final_report_invalid' },
  });
  assert.match(interrupted, /Codex analysis did not complete\./);
  assert.match(interrupted, /structured evidence review/);
  assert.match(interrupted, /Select Codex again to retry\./);

  const timedOut = formatSubscriptionComment({
    ...base,
    run: { status: 'failed', stopReason: 'global_timeout' },
  });
  assert.match(timedOut, /timeout-ms/);

  const unknown = formatSubscriptionComment({
    ...base,
    run: { status: 'failed', stopReason: 'raw_secret_reason_should_not_echo' },
  });
  assert.match(unknown, /Codex analysis did not complete\./);
  assert.doesNotMatch(unknown, /raw_secret_reason_should_not_echo/);
});
