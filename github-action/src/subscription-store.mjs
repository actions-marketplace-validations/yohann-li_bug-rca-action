import { randomUUID } from 'node:crypto';

const maxAuthBytes = 64 * 1024;
const leaseMs = 40 * 60_000;

export class SubscriptionError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function managedAuth(raw) {
  let auth;
  try {
    if (Buffer.byteLength(raw) <= maxAuthBytes) auth = JSON.parse(raw);
  } catch {}
  if (
    auth?.auth_mode !== 'chatgpt' ||
    auth.OPENAI_API_KEY ||
    !Number.isFinite(Date.parse(auth.last_refresh)) ||
    !['account_id', 'id_token', 'access_token', 'refresh_token'].every(
      (key) =>
        typeof auth.tokens?.[key] === 'string' &&
        /^[\w.-]+$/.test(auth.tokens[key]),
    )
  ) {
    throw new SubscriptionError(
      'login',
      'Open the Bug RCA setup wizard and sign in again using Codex.',
    );
  }
  return auth;
}

export function signedInUser(auth) {
  let subject;
  try {
    subject = JSON.parse(
      Buffer.from(auth.tokens.id_token.split('.')[1], 'base64url'),
    ).sub;
  } catch {}
  if (typeof subject !== 'string' || !subject || subject.length > 512) {
    throw new SubscriptionError(
      'login',
      'Codex did not return a usable ChatGPT user ID. Sign in again using the setup wizard.',
    );
  }
  return subject;
}

export function wasRefreshed(before, after) {
  return (
    Date.parse(after.last_refresh) > Date.parse(before.last_refresh) ||
    after.tokens.refresh_token !== before.tokens.refresh_token
  );
}

export function subscriptionKey(repoId, userId) {
  if (![repoId, userId].every((id) => Number.isSafeInteger(id) && id > 0))
    throw new SubscriptionError(
      'identity',
      'A valid GitHub repository and user ID are required.',
    );
  return `codex/${repoId}/${userId}.json`;
}

function decode(record, repoId, userId) {
  let state;
  try {
    state = JSON.parse(record.bytes);
  } catch {}
  if (
    state?.version !== 1 ||
    state.repoId !== repoId ||
    state.userId !== userId
  )
    throw new SubscriptionError(
      'identity',
      'This login is not bound to your GitHub user and repository. Run the setup wizard.',
    );
  return state;
}

export async function seedSubscription(
  store,
  repoId,
  userId,
  raw,
  { now = Date.now, installKey } = {},
) {
  const key = subscriptionKey(repoId, userId);
  const auth = managedAuth(raw);
  signedInUser(auth);
  const previous = await store.read(key, { metadataOnly: true });
  const state = previous && decode(previous, repoId, userId);
  if (state?.lease?.expires > now())
    throw new SubscriptionError(
      'busy',
      'A runner is using this login. Wait for it to finish before running setup again.',
    );
  const version = { version: 1, repoId, userId, revision: randomUUID() };
  let etag = previous?.etag;
  if (installKey) {
    etag = await store.write(
      key,
      {
        ...version,
        lease: { generation: randomUUID(), expires: now() + 2 * 60_000 },
      },
      etag,
    );
    if (etag) {
      try {
        await installKey();
      } catch (error) {
        await store.write(key, version, etag).catch(() => {});
        throw error;
      }
    }
  }
  if (
    (installKey && !etag) ||
    !(await store.write(key, { ...version, auth }, etag))
  )
    throw new SubscriptionError(
      'busy',
      'The login changed during setup. Run the wizard again after the current run finishes.',
    );
}

export async function useSubscription(
  store,
  repoId,
  userId,
  run,
  now = Date.now,
) {
  const key = subscriptionKey(repoId, userId);
  const record = await store.read(key);
  if (!record)
    throw new SubscriptionError(
      'login',
      'Run the Bug RCA setup wizard to connect your own Codex subscription to this repository.',
    );
  const state = decode(record, repoId, userId);
  if (state.lease?.expires > now())
    throw new SubscriptionError(
      'busy',
      'A run is already using your Codex login. Retry after it finishes.',
    );
  if (state.lease || !state.auth)
    throw new SubscriptionError(
      'login',
      'The previous run did not safely return your Codex login. Run the setup wizard to sign in again.',
    );
  const initial = managedAuth(JSON.stringify(state.auth));
  const user = signedInUser(initial);
  const generation = randomUUID();
  const etag = await store.write(
    key,
    {
      version: 1,
      repoId,
      userId,
      revision: state.revision,
      lease: { generation, expires: now() + leaseMs },
    },
    record.etag,
  );
  if (!etag)
    throw new SubscriptionError(
      'busy',
      'Your Codex login changed. Retry after the current run finishes.',
    );

  let latest;
  let failure;
  let result;
  try {
    result = await run(JSON.stringify(initial), (raw) => {
      const updated = managedAuth(raw);
      if (
        updated.tokens.account_id !== initial.tokens.account_id ||
        signedInUser(updated) !== user
      )
        throw new SubscriptionError(
          'identity',
          'Codex returned a different ChatGPT identity. Run the setup wizard to reconnect.',
        );
      latest = updated;
    });
  } catch (error) {
    failure = error;
  }
  // A failed restore/read or confirmed auth rejection may have consumed the old
  // refresh token. Invalidate that copy instead of putting it back in circulation.
  const auth = ['login', 'identity'].includes(failure?.code)
    ? undefined
    : latest;
  const refreshed = !!auth && wasRefreshed(initial, auth);
  const replacement = {
    version: 1,
    repoId,
    userId,
    revision: generation,
    auth,
  };
  let writeFailure;
  let saved = await store.write(key, replacement, etag).catch((error) => {
    writeFailure = error;
  });
  if (!saved) {
    // Reconcile a lost response after a successful revision update.
    const observed = await store.read(key).catch(() => undefined);
    saved =
      !!observed && decode(observed, repoId, userId).revision === generation;
  }
  if (!saved && writeFailure) throw writeFailure;
  if (!saved)
    throw new SubscriptionError(
      'storage',
      'Could not safely save Codex login state. Run the setup wizard to reconnect before retrying.',
    );
  if (failure) throw failure;
  if (!auth)
    throw new SubscriptionError(
      'login',
      'Codex login state was unavailable after the run. Run the setup wizard to reconnect.',
    );
  return { result, refreshed };
}
