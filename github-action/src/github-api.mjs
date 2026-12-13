import { httpUrl } from './github-event.mjs';
import { stateBranch } from './github-subscription-store.mjs';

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

  async function request(method, route, { body, version, ref } = {}) {
    const url = new URL(base);
    url.pathname = `${base.pathname.replace(/\/$/, '')}/repos/${repo}${route}`;
    if (ref) url.searchParams.set('ref', ref);
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': version ?? '2022-11-28',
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
  }

  function issuePath(issue) {
    if (!Number.isSafeInteger(issue) || issue < 1)
      throw new Error('Invalid GitHub issue number.');
    return `/issues/${issue}`;
  }
  const fieldApi = { version: '2026-03-10' };
  return {
    getRepository: () => request('GET', ''),
    getUserPermission: (login) =>
      request('GET', `/collaborators/${encodeURIComponent(login)}/permission`),
    getIssue: (issue) => request('GET', issuePath(issue)),
    postComment: (issue, body) =>
      request('POST', issuePath(issue) + '/comments', { body: { body } }),
    async claimFieldSelection(issue, { fieldId, valueId }) {
      issuePath(issue);
      const route = `/contents/requests/${issue}/${fieldId}-${valueId}.json`;
      for (let attempt = 0; ; attempt++) {
        try {
          await request('PUT', route, {
            body: {
              branch: stateBranch,
              message: 'Record Bug RCA Issue field request',
              content: Buffer.from('{}\n').toString('base64'),
            },
          });
          return true;
        } catch (error) {
          if (![409, 422].includes(error.status)) throw error;
          try {
            await request('GET', route, { ref: stateBranch });
            return false;
          } catch (readError) {
            if (readError.status !== 404) throw readError;
            if (error.status !== 409 || attempt === 2) throw error;
          }
        }
      }
    },
    async clearFieldSelection(issue, { fieldId, optionId }) {
      const route = issuePath(issue) + '/issue-field-values';
      const fields = await request('GET', route, fieldApi);
      if (
        !fields.some(
          (field) =>
            field.issue_field_id === fieldId &&
            field.data_type === 'single_select' &&
            field.single_select_option?.id === optionId,
        )
      )
        return false;
      try {
        await request('DELETE', `${route}/${fieldId}`, fieldApi);
        return true;
      } catch (error) {
        if (error.status !== 404) throw error;
        return false;
      }
    },
  };
}
