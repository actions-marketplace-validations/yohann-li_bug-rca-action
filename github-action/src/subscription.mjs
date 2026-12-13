import { input } from './github-event.mjs';
import {
  managedAuth,
  SubscriptionError,
  useSubscription,
} from './subscription-store.mjs';
import { createGitHubStore } from './github-subscription-store.mjs';

export async function authorizeSubscription(event, env, api) {
  const { repo, repository, actor, sender, eventAction, selection } = event;
  if (
    env.GITHUB_EVENT_NAME !== 'issues' ||
    eventAction !== 'field_added' ||
    !selection ||
    repository.private !== true ||
    (repository.visibility !== undefined &&
      repository.visibility !== 'private') ||
    repository.fork !== false ||
    env.GITHUB_SERVER_URL !== 'https://github.com' ||
    env.GITHUB_API_URL !== 'https://api.github.com' ||
    env.RUNNER_ENVIRONMENT !== 'github-hosted' ||
    env.RUNNER_OS !== 'Linux' ||
    env.GITHUB_REF !== `refs/heads/${repository.default_branch}` ||
    repository.full_name?.toLowerCase() !== repo.toLowerCase()
  ) {
    throw new SubscriptionError(
      'scope',
      'Codex subscription mode requires a GitHub-hosted Linux runner on the default branch of a trusted private repository.',
    );
  }
  if (
    actor?.type !== 'User' ||
    actor.id !== sender?.id ||
    String(actor.id) !== env.GITHUB_ACTOR_ID ||
    !/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(actor.login ?? '') ||
    actor.login.toLowerCase() !== env.GITHUB_ACTOR?.toLowerCase() ||
    actor.login.toLowerCase() !== env.GITHUB_TRIGGERING_ACTOR?.toLowerCase()
  ) {
    throw new SubscriptionError(
      'identity',
      'Only the GitHub user who selected Codex may use their Codex login.',
    );
  }
  const current = await api.getRepository();
  if (
    current.id !== repository.id ||
    String(current.id) !== env.GITHUB_REPOSITORY_ID ||
    current.private !== true ||
    current.visibility !== 'private' ||
    current.fork !== false ||
    current.default_branch !== repository.default_branch ||
    current.archived
  ) {
    throw new SubscriptionError(
      'scope',
      'The repository is no longer eligible for Codex subscription mode.',
    );
  }
  const permission = await api
    .getUserPermission(actor.login)
    .catch(() => undefined);
  if (
    permission?.user?.id !== actor.id ||
    !['write', 'admin'].includes(permission.permission)
  )
    throw new SubscriptionError(
      'identity',
      'GitHub could not confirm the selector’s write access to this private repository.',
    );
  return { repoId: current.id, userId: actor.id };
}

export async function runWithSubscription({
  env,
  repo,
  token,
  fetchImpl,
  store,
  binding,
  createAnalyzer,
  archiveRoot,
  config,
  analysisInput,
  secrets,
}) {
  if (
    input(env, 'api-key') ||
    input(env, 'base-url') ||
    input(env, 'agent', 'codex') !== 'codex'
  )
    throw new SubscriptionError(
      'configuration',
      'Codex subscription mode requires agent: codex and uses the official service. Remove api-key and base-url.',
    );
  const backend =
    store ??
    createGitHubStore({
      repo,
      releaseId: Number(input(env, 'subscription-release')),
      key: input(env, 'subscription-key'),
      token,
      fetchImpl,
    });
  return useSubscription(
    backend,
    binding.repoId,
    binding.userId,
    async (auth, receive) => {
      let authRejected = false;
      function remember(raw) {
        const parsed = managedAuth(raw);
        secrets.push(
          parsed.tokens.access_token,
          parsed.tokens.refresh_token,
          parsed.tokens.id_token,
        );
      }
      remember(auth);
      receive(auth); // Preserve the seed if core fails before starting Codex.
      let result;
      try {
        result = await createAnalyzer({
          archiveRoot,
          config,
          codexSubscription: {
            auth,
            receiveAuth(updated) {
              remember(updated);
              receive(updated);
            },
            rejectAuth() {
              authRejected = true;
            },
            authUnavailable() {
              authRejected = true;
            },
          },
        }).analyze(analysisInput);
      } catch {
        if (!authRejected)
          throw new SubscriptionError(
            'execution',
            'The Codex investigation stopped unexpectedly. Check the private workflow run.',
          );
      }
      if (authRejected)
        throw new SubscriptionError(
          'login',
          'Codex could not safely reuse this login. Open the setup wizard and sign in again.',
        );
      return result;
    },
  );
}
