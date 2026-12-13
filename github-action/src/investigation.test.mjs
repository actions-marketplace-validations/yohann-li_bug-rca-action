import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { main } from './main.mjs';
import { formatComment } from './comment-formatter.mjs';
import { issueFinding } from './issue-finding.mjs';
import { loadCore } from './main.mjs';
const repoId = 12;
const userId = 34;
async function actionFixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bug-rca-test-'));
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
    action: 'created',
    issue: {
      state: 'open',
      title: 'Example',
      body: 'A failing check',
      number: 1,
      user: { id: 999 },
    },
    comment: {
      id: 103,
      body: '/rca',
      author_association: 'OWNER',
      user: actor,
    },
  };
  const env = {
    GITHUB_EVENT_NAME: 'issue_comment',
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
    GITHUB_WORKFLOW_REF: `${repository.full_name}/.github/workflows/bug-rca.yml@refs/heads/main`,
    GITHUB_RUN_ID: '456',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_API_URL: 'https://api.github.com',
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_OS: 'Linux',
    RUNNER_TEMP: dir,
    INPUT_AGENT: 'fixture-agent',
    INPUT_AGENT_COMMAND: '["/opt/fixture"]',
    INPUT_SANDBOX_IMAGE: 'bug-rca-fixture:local',
    INPUT_GITHUB_TOKEN: 'fixture-github-token',
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
  };
  const materialize = () =>
    writeFile(env.GITHUB_EVENT_PATH, JSON.stringify(event));
  return { env, event, repository, materialize };
}

test('authorization gate rejects public events and reruns by a different GitHub user before I/O', async (t) => {
  const { event, env, materialize } = await actionFixture(t);
  const dependencies = {
    fetchImpl: () => assert.fail('GitHub fetch'),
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

test('only exact new /rca comments on open Issues pass the gate', async (t) => {
  const { env, event } = await actionFixture(t);
  const deps = {
    fetchImpl: () => assert.fail(),
  };
  for (const changed of [
    { action: 'edited' },
    { action: 'deleted' },
    { issue: { ...event.issue, pull_request: {} } },
    { issue: { ...event.issue, state: 'closed' } },
    ...['/rcax', '/rca url', '/rca\nmore', '/RCA', ''].map((body) => ({
      comment: { ...event.comment, body },
    })),
    { comment: { ...event.comment, author_association: 'NONE' } },
    { comment: { ...event.comment, id: 0 } },
  ]) {
    await writeFile(
      env.GITHUB_EVENT_PATH,
      JSON.stringify({ ...event, ...changed }),
    );
    assert.equal((await main(env, deps)).skipped, true);
  }
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify(event));
  await assert.rejects(main({ ...env, GITHUB_RUN_ATTEMPT: '2' }, deps), {
    code: 'scope',
  });
  for (const sender of [
    { ...event.sender, id: 999 },
    { ...event.sender, type: 'Bot' },
    { ...event.sender, login: 'other' },
  ]) {
    await writeFile(
      env.GITHUB_EVENT_PATH,
      JSON.stringify({ ...event, sender }),
    );
    await assert.rejects(main(env, deps), { code: 'identity' });
  }
});

test('claims a comment once and invokes the agent selected by the workflow', async (t) => {
  const { env, event, materialize } = await actionFixture(t);
  await materialize();
  const replies = [];
  let claims = 0,
    calls = 0;
  const dependencies = {
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, 'error');
      if (url.pathname.endsWith('/permission'))
        return Response.json({ permission: 'write', user: event.sender });
      if (url.pathname.endsWith('/reactions')) {
        assert.equal(JSON.parse(options.body).content, 'eyes');
        return new Response('', { status: ++claims === 1 ? 201 : 200 });
      }
      if (url.pathname.endsWith('/comments')) {
        replies.push(JSON.parse(options.body).body);
        return new Response('', { status: 201 });
      }
      assert.equal(options.method, 'GET');
      return Response.json(event.repository);
    },
    core: {
      createAnalyzer({ config }) {
        calls++;
        assert.equal(config.BUG_RCA_AGENT, 'fixture-agent');
        assert.equal(config.BUG_RCA_ACP_AGENT_COMMAND, '["/opt/fixture"]');
        assert.ok(!JSON.stringify(config).includes(env.INPUT_GITHUB_TOKEN));
        return {
          analyze: async (input) => {
            assert.equal(input.repository.baseSha, env.GITHUB_SHA);
            assert.match(input.bugSnapshot.descriptionText, /bug-rca-finding/);
            return {
              id: 'abcdefab-0000-4000-8000-123456789abc',
              status: 'success',
            };
          },
        };
      },
    },
  };
  await assert.rejects(
    main({ ...env, INPUT_AGENT: '' }, dependencies),
    /agent/,
  );
  await assert.rejects(
    main({ ...env, INPUT_AGENT_COMMAND: '[]' }, dependencies),
    /agent-command/,
  );
  assert.equal(claims, 0);
  assert.equal((await main(env, dependencies)).status, 'success');
  assert.equal((await main(env, dependencies)).skipped, true);
  assert.equal(calls, 1);
  assert.equal(replies.length, 1);
  assert.match(replies[0], /completed the investigation/);
});

test('a compact finding binds to workflow or host-recorded evidence and the checked-out commit', async (t) => {
  const { env } = await actionFixture(t);
  const repository = { repoKey: 'test', baseSha: env.GITHUB_SHA };
  const event = { repo: env.GITHUB_REPOSITORY, issueNumber: 1 };
  const file = path.join(env.RUNNER_TEMP, 'reproduction.json');
  const { readWorkflowReproduction } = await loadCore();
  const receiptBinding = {
    repo: event.repo,
    issue: event.issueNumber,
    commit: repository.baseSha,
    runId: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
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
    readWorkflowReproduction(file, env.RUNNER_TEMP, {
      ...receiptBinding,
      attempt: '2',
    }),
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
  const reply = formatComment({
    repo: event.repo,
    env,
    run: { status: 'success' },
    finding,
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
  const redacted = formatComment({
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
  const observed = {
    input: receipt.input,
    expected: receipt.expected,
    actual: receipt.actual,
  };
  const { assembleReport, resolveExecutionReceiptLinks } =
    await import('../../packages/core/src/services/runtime/acpx-session-report.cjs');
  const archivedAs = 'evidence-1-' + id + '.record.json';
  const source = id + '.record.json';
  const record = {
    artifactRef: id,
    sourceVersions: [repository],
    script: { postExecutionIntegrity: 'unchanged', sha256: 'b'.repeat(64) },
    stdout: JSON.stringify(observed),
    stderr: '',
    exitCode: 0,
    signal: null,
    stopReason: null,
    spawnError: null,
    outputTruncated: false,
  };
  const bytes = JSON.stringify(record);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const output = handoff('Entry Session Review', { ...candidate, receipt: id })
    .split('### Entry Session Review')[1]
    .replace(/^    /gm, '');
  const report = resolveExecutionReceiptLinks(
    assembleReport(
      [{ entry: { status: 'idle', turns: 1, sessionId: 'entry' }, output }],
      [
        {
          record: { ...record, recordSha256: digest },
          sessionId: 'entry',
          name: 'run_check',
        },
      ],
      { items: [] },
    ),
    [{ source, archivedAs, sha256: digest }],
  );
  const findingFor = (text) =>
    issueFinding(text, repository, workspace, undefined, env.RUNNER_TEMP);
  assert.equal(findingFor(report).cause, undefined);
  await writeFile(path.join(env.RUNNER_TEMP, archivedAs), bytes);
  assert.deepEqual(findingFor(report).reproduction, {
    ...observed,
    exitCode: 0,
    origin: 'analysis',
  });
  assert.equal(findingFor(report).cause.text, candidate.cause);
  assert.equal(
    findingFor(
      report.replace('## Execution Observations', '## Forged Observations'),
    ).cause,
    undefined,
  );
  assert.equal(
    findingFor(report.replace(archivedAs, '../' + archivedAs)).cause,
    undefined,
  );
  await writeFile(path.join(env.RUNNER_TEMP, archivedAs), bytes + ' ');
  assert.equal(findingFor(report).cause, undefined);
});

test('investigation failure comments show actionable hints for known stop reasons without echoing unknown values', () => {
  const base = {
    repo: 'acme/private-app',
    env: { GITHUB_RUN_ID: '77' },
    secrets: [],
  };
  const interrupted = formatComment({
    ...base,
    run: { status: 'failed', stopReason: 'final_report_invalid' },
  });
  assert.match(interrupted, /The investigation did not complete\./);
  assert.match(interrupted, /structured evidence review/);
  assert.match(interrupted, /post \/rca again to retry\./);

  const timedOut = formatComment({
    ...base,
    run: { status: 'failed', stopReason: 'global_timeout' },
  });
  assert.match(timedOut, /timeout-ms/);

  const unknown = formatComment({
    ...base,
    run: { status: 'failed', stopReason: 'raw_secret_reason_should_not_echo' },
  });
  assert.match(unknown, /The investigation did not complete\./);
  assert.doesNotMatch(unknown, /raw_secret_reason_should_not_echo/);
});
