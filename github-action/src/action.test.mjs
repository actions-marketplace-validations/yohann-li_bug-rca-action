import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { redact } from './comment-formatter.mjs';
import { createGitHubApi } from './github-api.mjs';
const repository = {
  full_name: 'test-owner/test-repo',
  default_branch: 'main',
  private: false,
};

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

test('redacts provider keys, GitHub tokens, and Bearer tokens in comments', () => {
  const secrets = ['fixture-provider', 'fixture-github', 'test key/value'];
  const comment = redact(
    'fixture-provider fixture-github Bearer unknown-token test%20key%2Fvalue',
    secrets,
  );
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
