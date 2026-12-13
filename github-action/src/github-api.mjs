import { httpUrl } from './github-event.mjs';

export function createGitHubApi({
  baseUrl = 'https://api.github.com',
  token,
  repo,
  fetchImpl = fetch,
  timeoutMs = 15_000,
}) {
  const base = httpUrl(baseUrl, 'GITHUB_API_URL');
  if (base.protocol !== 'https:' && base.hostname !== '127.0.0.1')
    throw new Error(
      'GITHUB_API_URL requires HTTPS or a 127.0.0.1 test endpoint.',
    );
  if (
    !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repo) ||
    /\/\.{1,2}$/.test(repo)
  )
    throw new Error('Invalid GitHub API repository.');
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2_147_483_647
  )
    throw new Error('Invalid GitHub API timeout.');
  if (token && /[\r\n\0]/.test(token)) throw new Error('Invalid github-token.');

  async function request(method, route, { body } = {}) {
    const url = new URL(base);
    url.pathname = `${base.pathname.replace(/\/$/, '')}/repos/${repo}${route}`;
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    if (method !== 'GET' && !token)
      throw new Error(
        'Set github-token with permission to update the repository.',
      );
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      const reason =
        error?.name === 'TimeoutError'
          ? 'timed out'
          : 'could not connect or received a redirect';
      throw new Error(`GitHub API ${method} ${reason}.`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(
        new Error(
          `GitHub API ${method} returned HTTP ${response.status}. Check the issue number and token permissions.`,
        ),
        { status: response.status },
      );
    }
    if (method === 'GET') {
      try {
        return await response.json();
      } catch {
        throw new Error('GitHub API returned invalid JSON.');
      }
    }
    await response.body?.cancel().catch(() => {});
    return response.status;
  }

  function issuePath(issue) {
    if (!Number.isSafeInteger(issue) || issue < 1)
      throw new Error('Invalid GitHub issue number.');
    return `/issues/${issue}`;
  }
  return {
    getRepository: () => request('GET', ''),
    getUserPermission: (login) =>
      request('GET', `/collaborators/${encodeURIComponent(login)}/permission`),
    getIssue: (issue) => request('GET', issuePath(issue)),
    postComment: (issue, body) =>
      request('POST', issuePath(issue) + '/comments', { body: { body } }),
    async claimComment(issue, commentId) {
      issuePath(issue);
      if (!Number.isSafeInteger(commentId) || commentId < 1)
        throw new Error('Invalid GitHub comment ID.');
      const status = await request(
        'POST',
        `/issues/comments/${commentId}/reactions`,
        {
          body: { content: 'eyes' },
        },
      );
      return status === 201;
    },
  };
}
