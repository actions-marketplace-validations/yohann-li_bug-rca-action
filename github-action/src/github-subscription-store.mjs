import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { SubscriptionError } from './subscription-store.mjs';

export const stateBranch = 'bug-rca-codex-state';
export const stateReleaseTag = 'bug-rca-codex-login';
export const stateMarker =
  'Bug RCA manages this reference. It contains Codex login revision metadata only.\n';
const maxAssetBytes = 96 * 1024;
const sha = /^[a-f0-9]{40}$/;
const revision = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export const secretName = (userId) => `BUG_RCA_CODEX_KEY_${userId}`;

function unavailable() {
  return new SubscriptionError(
    'storage',
    'The private GitHub Codex credential store is unavailable. Check workflow Contents write access and the setup resources.',
  );
}

function aad(key, state) {
  return Buffer.from(`bug-rca:codex:1:${key}:${state.revision}`);
}

function encrypt(auth, encryptionKey, key, state) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  cipher.setAAD(aad(key, state));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(auth)),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

function decrypt(bytes, encryptionKey, key, state) {
  try {
    if (bytes.length <= 28 || bytes.length > maxAssetBytes) throw Error();
    const cipher = createDecipheriv(
      'aes-256-gcm',
      encryptionKey,
      bytes.subarray(0, 12),
    );
    cipher.setAAD(aad(key, state));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([
        cipher.update(bytes.subarray(28)),
        cipher.final(),
      ]).toString('utf8'),
    );
  } catch {
    throw new SubscriptionError(
      'login',
      'GitHub could not unlock this Codex login. If you just reconnected, select Codex again. Otherwise, open the setup wizard.',
    );
  }
}

export function createGitHubStore({
  repo,
  releaseId,
  key: encodedKey,
  token,
  fetchImpl = fetch,
}) {
  if (
    !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo ?? '') ||
    /\/\.{1,2}$/.test(repo) ||
    !Number.isSafeInteger(releaseId) ||
    releaseId <= 0 ||
    !token ||
    /[\r\n\0]/.test(token)
  )
    throw unavailable();
  if (!/^[a-z0-9_-]{43}$/i.test(encodedKey ?? '')) {
    throw new SubscriptionError(
      'login',
      'Run the Bug RCA setup wizard to connect your own Codex subscription to this repository.',
    );
  }
  const encryptionKey = Buffer.from(encodedKey, 'base64url');
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  const base = `https://api.github.com/repos/${repo}`;
  const assets = `/releases/assets/`;
  let storeVerification;

  async function send(url, options) {
    try {
      return await fetchImpl(url, {
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
        ...options,
      });
    } catch {
      throw unavailable();
    }
  }

  async function request(route, method = 'GET', body, allow = []) {
    const response = await send(new URL(base + route), {
      method,
      headers: {
        ...headers,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (allow.includes(response.status) || response.status === 204) {
      await response.body?.cancel();
      return { status: response.status };
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    return {
      status: response.status,
      data: await response.json().catch(() => {
        throw unavailable();
      }),
    };
  }

  async function verifyStore() {
    storeVerification ??= request(`/releases/${releaseId}`).then(({ data }) => {
      if (
        data?.id !== releaseId ||
        data.tag_name !== stateReleaseTag ||
        data.draft !== true
      )
        throw unavailable();
    });
    await storeVerification;
  }

  async function metadata(key) {
    const match = /^codex\/(\d+)\/(\d+)\.json$/.exec(key);
    if (!match) throw unavailable();
    const { status, data } = await request(
      `/contents/${key}?ref=${stateBranch}`,
      'GET',
      undefined,
      [404],
    );
    if (status === 404) return undefined;
    let state;
    try {
      state = JSON.parse(Buffer.from(data.content, 'base64').toString('utf8'));
    } catch {
      throw unavailable();
    }
    if (
      !sha.test(data.sha) ||
      state?.version !== 1 ||
      state.repoId !== Number(match[1]) ||
      state.userId !== Number(match[2]) ||
      !revision.test(state.revision) ||
      (state.assetId !== undefined &&
        (!Number.isSafeInteger(state.assetId) || state.assetId <= 0))
    )
      throw unavailable();
    return { etag: data.sha, state };
  }

  async function upload(key, state, auth) {
    const name = `login-${state.userId}-${state.revision}.bin`;
    const url = new URL(
      `https://uploads.github.com/repos/${repo}/releases/${releaseId}/assets`,
    );
    url.searchParams.set('name', name);
    const response = await send(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/octet-stream' },
      body: encrypt(auth, encryptionKey, key, state),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw unavailable();
    }
    const asset = await response.json().catch(() => {
      throw unavailable();
    });
    if (
      asset?.name !== name ||
      !Number.isSafeInteger(asset.id) ||
      asset.id <= 0
    )
      throw unavailable();
    return asset.id;
  }

  async function download(id) {
    let response = await send(new URL(base + assets + id), {
      headers: { ...headers, accept: 'application/octet-stream' },
      redirect: 'manual',
    });
    if (response.status === 302) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      let url;
      try {
        url = new URL(location);
      } catch {
        throw unavailable();
      }
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.port ||
        !url.hostname.endsWith('.githubusercontent.com')
      )
        throw unavailable();
      response = await send(url, {});
    }
    if (
      !response.ok ||
      Number(response.headers.get('content-length')) > maxAssetBytes
    ) {
      await response.body?.cancel();
      throw unavailable();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      if (size > maxAssetBytes) throw unavailable();
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async function discard(id) {
    if (id)
      await request(assets + id, 'DELETE', undefined, [404]).catch(() => {});
  }

  return {
    async read(key, { metadataOnly = false } = {}) {
      await verifyStore();
      let record = await metadata(key);
      if (!record) return undefined;
      if (!metadataOnly && record.state.assetId) {
        try {
          record.state.auth = decrypt(
            await download(record.state.assetId),
            encryptionKey,
            key,
            record.state,
          );
        } catch (error) {
          const current = await metadata(key);
          if (!current || current.etag === record.etag) throw error;
          record = current;
          if (record.state.assetId)
            record.state.auth = decrypt(
              await download(record.state.assetId),
              encryptionKey,
              key,
              record.state,
            );
        }
      }
      return { etag: record.etag, bytes: JSON.stringify(record.state) };
    },

    async write(key, { auth, ...state }, etag) {
      await verifyStore();
      const previous = await metadata(key);
      if (previous?.etag !== etag) return undefined;
      if (auth) state.assetId = await upload(key, state, auth);

      const route = `/contents/${key}`;
      const body = {
        message: 'Update Bug RCA login revision',
        branch: stateBranch,
        content: Buffer.from(JSON.stringify(state)).toString('base64'),
        ...(etag ? { sha: etag } : {}),
      };
      for (let attempt = 0; attempt < 3; attempt++) {
        const response = await request(route, 'PUT', body, [409, 422]).catch(
          () => undefined,
        );
        const next = response?.data?.content?.sha;
        if (sha.test(next)) {
          await discard(previous?.state.assetId);
          return next;
        }
        // Check the current pointer before retrying or deleting an uploaded
        // asset. A lost response may already have committed this revision.
        const current = await metadata(key);
        if (
          current &&
          JSON.stringify(current.state) === JSON.stringify(state)
        ) {
          await discard(previous?.state.assetId);
          return current.etag;
        }
        if (current?.etag !== etag) break;
      }
      await discard(state.assetId);
      return undefined;
    },
  };
}
