import { createHash } from 'node:crypto';
import {
  lstatSync,
  realpathSync,
  openSync,
  fstatSync,
  readFileSync,
  closeSync,
  constants,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ProjectProfileSnapshot } from '../analysis/runtime.types';

const key = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const sha = /^[a-f0-9]{64}$/;
const manifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  repoKey: z.string().regex(key),
  version: z.string().trim().min(1).max(80),
  reviewedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime().optional(),
  commits: z
    .array(z.string().regex(/^[a-f0-9]{40}$/))
    .min(1)
    .max(100),
  sources: z.array(z.string().trim().min(1).max(500)).min(1).max(30),
  files: z
    .array(
      z.strictObject({
        path: z.string().regex(/^[A-Za-z0-9_./-]+\.md$/),
        sha256: z.string().regex(sha),
      }),
    )
    .min(1)
    .max(8),
});
const digest = (b: string | Buffer) =>
  createHash('sha256').update(b).digest('hex');
const invalid = () =>
  new Error(
    'Project profile is unsafe, malformed, or has a hash mismatch: check the project-profiles path, manifest, version, and file digests and retry',
  );

function read(root: string, relative: string): string {
  const segments = relative.split('/');
  if (
    segments.some((s) => !s || s === '.' || s === '..') ||
    path.isAbsolute(relative) ||
    relative.includes('\\')
  )
    throw invalid();
  let target = root;
  for (const segment of segments) {
    target = path.join(target, segment);
    if (lstatSync(target).isSymbolicLink()) throw invalid();
  }
  const before = lstatSync(target);
  if (
    !before.isFile() ||
    before.nlink !== 1 ||
    before.size > 64 * 1024 ||
    realpathSync(target) !== target
  )
    throw invalid();
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const after = fstatSync(fd);
    if (
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.size !== after.size ||
      after.nlink !== 1
    )
      throw invalid();
    const bytes = readFileSync(fd);
    if (bytes.length > 64 * 1024) throw invalid();
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    closeSync(fd);
  }
}

/** Only operator-maintained profiles. Bug text, report contents and model output never select paths. */
export function loadProjectProfile(
  root: string,
  repoKey: string,
  baseSha: string,
  requiredRoot = false,
): ProjectProfileSnapshot {
  if (!key.test(repoKey) || !/^[a-f0-9]{40}$/.test(baseSha)) throw invalid();
  const snapshot: ProjectProfileSnapshot = {
    repoKey,
    baseSha,
    status: 'missing',
    files: [],
  };
  try {
    let stat;
    try {
      stat = lstatSync(root);
    } catch (error) {
      if (!requiredRoot && (error as NodeJS.ErrnoException).code === 'ENOENT')
        return snapshot;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
    root = realpathSync(root);
    const dir = path.join(root, repoKey);
    try {
      stat = lstatSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return snapshot;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw invalid();
    const manifestText = read(root, repoKey + '/profile.json');
    const manifest = manifestSchema.parse(JSON.parse(manifestText));
    if (
      manifest.repoKey !== repoKey ||
      new Set(manifest.files.map((f) => f.path)).size !==
        manifest.files.length ||
      !manifest.files.some((f) => f.path === 'AGENTS.md')
    )
      throw invalid();
    for (const file of manifest.files)
      if (file.path.split('/').some((s) => !s || s === '..' || s === '.'))
        throw invalid();
    const metadata = { ...snapshot, version: manifest.version, manifestText };
    if (
      manifest.expiresAt &&
      Date.parse(manifest.expiresAt) <= Date.parse(manifest.reviewedAt)
    )
      throw invalid();
    if (manifest.expiresAt && Date.now() >= Date.parse(manifest.expiresAt))
      return { ...metadata, status: 'expired', sha256: digest(manifestText) };
    if (!manifest.commits.includes(baseSha))
      return {
        ...metadata,
        status: 'not_applicable',
        sha256: digest(manifestText),
      };
    let total = Buffer.byteLength(manifestText);
    const files = manifest.files.map((file) => {
      const text = read(root, repoKey + '/' + file.path);
      total += Buffer.byteLength(text);
      if (total > 128 * 1024 || digest(text) !== file.sha256) throw invalid();
      return { ...file, text };
    });
    const loaded: ProjectProfileSnapshot = {
      ...metadata,
      status: 'loaded',
      files,
      sha256: digest(JSON.stringify({ manifestText, files })),
    };
    if (Buffer.byteLength(JSON.stringify(loaded)) > 160 * 1024) throw invalid();
    return loaded;
  } catch {
    throw invalid();
  }
}
