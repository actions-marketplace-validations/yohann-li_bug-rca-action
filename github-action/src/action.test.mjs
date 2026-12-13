import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { formatComment } from './comment-formatter.mjs';
import { createGitHubApi } from './github-api.mjs';
import { buildAnalysis, parseGitHubEvent } from './github-event.mjs';
import { main } from './main.mjs';
import { publish } from './publish.mjs';

const runId = '12345678-1234-4123-8123-123456789abc';
const issue = {
  number: 12,
  title: 'Stale badge',
  body: 'Refresh after saving.',
};
const repository = {
  full_name: 'test-owner/test-repo',
  default_branch: 'main',
  private: false,
};

async function fixture(t, overrides = {}, envOverrides = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'bug-rca-action-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    GITHUB_EVENT_NAME: 'issue_comment',
    GITHUB_EVENT_PATH: path.join(dir, 'event.json'),
    GITHUB_WORKSPACE: dir,
    GITHUB_OUTPUT: path.join(dir, 'output.txt'),
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md'),
    GITHUB_SHA: 'a'.repeat(40),
    RUNNER_TEMP: dir,
    INPUT_API_KEY: 'example-provider-key',
    INPUT_SANDBOX_IMAGE: 'bug-rca-fixture:local',
    INPUT_MODEL: 'test-model',
    ...envOverrides,
  };
  await writeFile(
    env.GITHUB_EVENT_PATH,
    JSON.stringify({
      issue,
      repository,
      comment: { body: '/rca', author_association: 'MEMBER' },
      ...overrides,
    }),
  );
  return { dir, env };
}

async function loopback(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('only a full trigger token starts the comment investigation', async (t) => {
  const { env } = await fixture(t);
  assert.equal((await parseGitHubEvent(env)).issueNumber, 12);
  for (const body of ['/rcabogus', 'Please run /rca', 'Hello\n/rca']) {
    const { env } = await fixture(t, {
      comment: { body, author_association: 'OWNER' },
    });
    assert.equal((await parseGitHubEvent(env)).skipped, true);
  }
  const { env: custom } = await fixture(
    t,
    { comment: { body: '/inspect', author_association: 'OWNER' } },
    { INPUT_TRIGGER_COMMAND: '/inspect' },
  );
  assert.equal((await parseGitHubEvent(custom)).skipped, false);
});

test('untrusted commenters skip before model validation and perform no fetches', async (t) => {
  for (const author_association of ['NONE', 'FIRST_TIME_CONTRIBUTOR']) {
    const { env } = await fixture(
      t,
      {
        comment: { body: '/rca ftp://outside.invalid', author_association },
      },
      { INPUT_API_KEY: '', INPUT_MODEL: '' },
    );
    const fetchImpl = () => assert.fail('Unexpected GitHub API request');
    assert.equal((await main(env, { fetchImpl })).skipped, true);
    assert.match(await readFile(env.GITHUB_OUTPUT, 'utf8'), /skipped=true/);
  }
});

test('extracts a validated preview URL from the comment, with input taking precedence', async (t) => {
  const { env } = await fixture(t, {
    comment: {
      body: '/rca https://preview.example/path?mode=test',
      author_association: 'COLLABORATOR',
    },
  });
  const event = await parseGitHubEvent(env);
  assert.equal(event.previewUrl, 'https://preview.example/path?mode=test');
  assert.match(
    buildAnalysis(event, issue, env).analysisInput.bugSnapshot.observedBehavior,
    /preview\.example/,
  );
  assert.equal(
    (
      await parseGitHubEvent({
        ...env,
        INPUT_PREVIEW_URL: 'http://preview.example/other',
      })
    ).previewUrl,
    'http://preview.example/other',
  );
  for (const url of [
    'ftp://preview.example',
    'javascript:alert(1)',
    'https://user:key@preview.example',
  ]) {
    const { env } = await fixture(t, {
      comment: { body: '/rca ' + url, author_association: 'OWNER' },
    });
    await assert.rejects(parseGitHubEvent(env), /Comment preview URL/);
  }
});

test('builds isolated Codex and Claude BYOK configuration', async (t) => {
  const { env } = await fixture(t);
  const event = await parseGitHubEvent(env);
  const { config, analysisInput } = buildAnalysis(event, issue, env);
  assert.throws(
    () => buildAnalysis(event, issue, { ...env, INPUT_SANDBOX_IMAGE: '' }),
    /Set sandbox-image/,
  );
  assert.equal(config.BUG_RCA_RUNTIME_BACKEND, 'docker');
  assert.throws(() => buildAnalysis(event, issue, {
    ...env, INPUT_RUNTIME_BACKEND: 'local-process',
  }), /trusted full checkout/);
  assert.throws(() => buildAnalysis(event, issue, {
    ...env, INPUT_RUNTIME_BACKEND: 'local-process', INPUT_AUTH_MODE: 'codex-subscription',
  }), /Linux Docker backend/);
  assert.equal(config.BUG_RCA_DOCKER_MODE, 'local');
  assert.equal(config.BUG_RCA_AGENT, 'codex');
  assert.equal(config.BUG_RCA_OPENAI_API_KEY, env.INPUT_API_KEY);
  assert.equal(config.BUG_RCA_OPENAI_BASE_URL, 'https://api.openai.com/v1');
  assert.equal(config.BUG_RCA_OPENAI_MODEL, 'test-model');
  assert.equal(config.BUG_RCA_CLAUDE_API_KEY, undefined);
  assert.deepEqual(analysisInput.repository, {
    repoKey: 'test-repo',
    gitUrl: 'https://github.com/test-owner/test-repo.git',
    branch: 'main',
    baseSha: env.GITHUB_SHA,
  });
  const codexHigh = { ...env, INPUT_CODEX_EFFORT: 'high' };
  assert.equal(
    buildAnalysis(event, issue, codexHigh).config.BUG_RCA_CODEX_EFFORT,
    'high',
  );
  const claude = { ...env, INPUT_AGENT: 'claude' };
  const values = buildAnalysis(event, issue, claude).config;
  assert.equal(values.BUG_RCA_AGENT, 'claude');
  assert.equal(values.BUG_RCA_CLAUDE_API_KEY, env.INPUT_API_KEY);
  assert.equal(values.BUG_RCA_CLAUDE_BASE_URL, 'https://api.anthropic.com');
  assert.equal(values.BUG_RCA_CLAUDE_MODEL, 'test-model');
  assert.equal(values.BUG_RCA_OPENAI_API_KEY, undefined);
  for (const settings of [env, claude]) {
    assert.throws(
      () => buildAnalysis(event, issue, { ...settings, INPUT_API_KEY: '' }),
      /api-key/,
    );
    assert.throws(
      () => buildAnalysis(event, issue, { ...settings, INPUT_MODEL: '' }),
      /model/,
    );
    assert.throws(
      () =>
        buildAnalysis(event, issue, {
          ...settings,
          INPUT_BASE_URL: 'https://provider.invalid?',
        }),
      /base-url/,
    );
  }
  assert.throws(
    () => buildAnalysis(event, issue, { ...env, INPUT_AGENT: 'other' }),
    /agent must be/,
  );
  assert.throws(
    () => buildAnalysis(event, issue, { ...env, INPUT_CODEX_EFFORT: 'max' }),
    /codex-effort/,
  );
  assert.throws(
    () =>
      buildAnalysis(event, issue, { ...claude, INPUT_CODEX_EFFORT: 'medium' }),
    /codex-effort/,
  );
});

test('the API-key Action archives a separately publishable report with verified CI evidence', async (t) => {
  const { env, dir } = await fixture(t, {}, {
    GITHUB_RUN_ID: '30',
    GITHUB_RUN_ATTEMPT: '2',
    INPUT_POST_COMMENT: 'false',
    INPUT_COMMENT_ARTIFACT: 'true',
  });
  const receipt = {
    version: 2, repo: repository.full_name, issue: 12, commit: env.GITHUB_SHA,
    runId: '30', attempt: '2', status: 'observed', input: 'blue badge',
    expected: { badge: 'hidden' }, actual: { badge: 'visible' }, exitCode: 1,
  };
  env.INPUT_REPRODUCTION_RECEIPT = path.join(dir, 'receipt.json');
  await writeFile(env.INPUT_REPRODUCTION_RECEIPT, JSON.stringify(receipt));
  let calls = 0;
  const dependencies = {
    fetchImpl: () => assert.fail('investigation has no reason to call GitHub'),
    core: { createAnalyzer: () => ({ analyze: async (input) => {
      calls++;
      assert.deepEqual(input.workflowReproduction, receipt);
      assert.equal(input.bugSnapshot.descriptionText, issue.body);
      return { id: runId, status: 'success', result: { reportText: 'Fixture report' } };
    } }) },
  };
  await assert.rejects(main({ ...env, GITHUB_RUN_ATTEMPT: '3' }, dependencies), /bound to this Issue/);
  assert.equal(calls, 0);
  await main(env, dependencies);
  assert.equal(calls, 1);
  assert.match(await readFile(env.GITHUB_STEP_SUMMARY, 'utf8'), /A difference was observed/);
  const output = await readFile(env.GITHUB_OUTPUT, 'utf8');
  const artifact = /^comment-path=(.+)$/m.exec(output)[1];
  const envelope = JSON.parse(await readFile(artifact, 'utf8'));
  assert.match(envelope.body, /Fixture report/);
  await assert.rejects(publish({
    ...env, INPUT_COMMENT_PATH: artifact, GITHUB_RUN_ATTEMPT: '3',
  }, dependencies.fetchImpl), /does not match this Issue/);
  const posted = [];
  const base = await loopback(t, async (req, res) => {
    for await (const chunk of req) posted.push(chunk);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end('{}');
  });
  assert.equal(await publish({
    ...env, INPUT_COMMENT_PATH: artifact, INPUT_GITHUB_TOKEN: 'fixture-token',
    GITHUB_API_URL: base,
  }), true);
  assert.equal(JSON.parse(Buffer.concat(posted)).body, envelope.body);
});

test('auto artifact upload is limited to private repositories and accepts explicit overrides', async (t) => {
  for (const privacy of [false, true, undefined]) {
    const { env } = await fixture(t, {
      repository: { ...repository, private: privacy },
    });
    assert.equal(
      (await parseGitHubEvent(env)).shouldUploadArtifacts,
      privacy === true,
    );
    for (const flag of ['true', 'false']) {
      assert.equal(
        (await parseGitHubEvent({ ...env, INPUT_UPLOAD_ARTIFACTS: flag }))
          .shouldUploadArtifacts,
        flag === 'true',
      );
    }
  }
});

test('redacts provider keys, GitHub tokens, and Bearer tokens in comments', () => {
  const secrets = ['fixture-provider', 'fixture-github', 'test key/value'];
  const comment = formatComment({
    run: { id: runId, status: 'success' },
    report:
      'fixture-provider fixture-github Bearer unknown-token test%20key%2Fvalue',
    previewUrl: 'https://preview.example/?key=test%20key%2Fvalue',
    shouldUploadArtifacts: false,
    secrets,
  });
  assert.match(comment, /Success/);
  assert.match(comment, /Artifact upload is disabled/);
  for (const secret of [...secrets, 'unknown-token', 'test%20key%2Fvalue'])
    assert.ok(!comment.includes(secret));
  assert.match(comment, /\[REDACTED\]/);
});

test('rejects GitHub API redirects before a second request', async (t) => {
  let requests = 0;
  const baseUrl = await loopback(t, (_request, response) => {
    requests++;
    response.writeHead(302, { location: 'https://outside.invalid/redirect' });
    response.end();
  });
  const fetchImpl = (url, options) => {
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(options.redirect, 'error');
    return fetch(url, options);
  };
  const api = createGitHubApi({
    baseUrl,
    repo: repository.full_name,
    fetchImpl,
  });
  await assert.rejects(api.getIssue(12), /redirect/);
  assert.equal(requests, 1);
  assert.throws(
    () =>
      createGitHubApi({
        baseUrl: 'http://outside.invalid',
        repo: repository.full_name,
      }),
    /HTTPS/,
  );
});

test('the CLI loads Core from the Action revision and prepares a redacted Issue comment without write access', async (t) => {
  const requests = [];
  const baseUrl = await loopback(t, async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({
      url: request.url,
      method: request.method,
      authorization: request.headers.authorization,
      body,
    });
    response.writeHead(request.method === 'GET' ? 200 : 201, {
      'content-type': 'application/json',
    });
    response.end(JSON.stringify(request.method === 'GET' ? issue : { id: 42 }));
  });
  const { dir, env } = await fixture(
    t,
    { issue: undefined },
    {
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_API_URL: baseUrl + '/api/v3',
      INPUT_ISSUE_NUMBER: '12',
      INPUT_AGENT: 'codex',
      INPUT_PREVIEW_URL: 'https://preview.example',
      INPUT_GITHUB_TOKEN: 'example-comment-token',
      INPUT_COMMENT_ARTIFACT: 'true',
      GITHUB_RUN_ID: '31',
      GITHUB_RUN_ATTEMPT: '1',
    },
  );
  const releaseRoot = path.join(dir, 'action-release');
  const source = path.join(releaseRoot, 'github-action', 'src');
  const core = path.join(releaseRoot, 'packages', 'core', 'dist');
  await cp(new URL('./', import.meta.url), source, { recursive: true });
  await mkdir(core, { recursive: true });
  await writeFile(path.join(core, 'package.json'), '{"type":"module"}');
  await writeFile(
    path.join(core, 'index.js'),
    `
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
export function createAnalyzer({ archiveRoot, config }) {
  assert.equal(config.BUG_RCA_RUNTIME_BACKEND, 'docker');
  assert.equal(config.BUG_RCA_DOCKER_MODE, 'local');
  assert.equal(config.BUG_RCA_AGENT, 'codex');
  return { async analyze(input) {
    assert.equal(input.bugSnapshot.subject, 'Stale badge');
    assert.equal(input.bugSnapshot.observedBehavior, 'Preview URL: https://preview.example/');
    const evidence = path.join(archiveRoot, '${runId}', 'evidence');
    await mkdir(evidence, { recursive: true });
    await mkdir(path.join(archiveRoot, 'replay'));
    await writeFile(path.join(evidence, 'report.md'), 'Evidence example-provider-key example-comment-token Bearer report-token');
    return { id: '${runId}', status: 'success', stopReason: null, result: {} };
  } };
}
`,
  );
  const child = spawn(
    process.execPath,
    [path.join(source, 'main.mjs')],
    {
      env,
      cwd: dir,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  const stderr = [];
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const [code] = await once(child, 'close');
  assert.equal(code, 0, Buffer.concat(stderr).toString());
  const outputs = Object.fromEntries(
    (await readFile(env.GITHUB_OUTPUT, 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => [
        line.slice(0, line.indexOf('=')),
        line.slice(line.indexOf('=') + 1),
      ]),
  );
  assert.deepEqual(outputs, {
    'run-id': runId,
    status: 'success',
    'stop-reason': '',
    'report-path': path.join(outputs['archive-dir'], 'evidence', 'report.md'),
    'archive-dir': path.join(path.dirname(outputs['replay-dir']), runId),
    'replay-dir': path.join(path.dirname(outputs['archive-dir']), 'replay'),
    'should-upload-artifacts': 'false',
    'comment-path': path.join(path.dirname(outputs['replay-dir']), 'issue-comment.json'),
    skipped: 'false',
  });
  assert.deepEqual(
    requests.map(({ url, method, authorization }) => [
      url,
      method,
      authorization,
    ]),
    [
      [
        '/api/v3/repos/test-owner/test-repo/issues/12',
        'GET',
        'Bearer example-comment-token',
      ],
    ],
  );
  const comment = JSON.parse(await readFile(outputs['comment-path'], 'utf8')).body;
  assert.equal(await readFile(env.GITHUB_STEP_SUMMARY, 'utf8'), comment + '\n');
  assert.match(
    comment,
    /Evidence \[REDACTED\] \[REDACTED\] Bearer \[REDACTED\]/,
  );
});
