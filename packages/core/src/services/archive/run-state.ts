import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { AnalysisRun, BugAttachment } from '../analysis/analysis.types';
import { BugRcaOutputSchema } from '../investigation/output.schema';
import {
  checkedDirectory,
  readArchiveJson,
  unavailable,
} from './archive-files';
import {
  analysisIdPattern,
  archiveEvidenceDirectory,
  archiveSnapshotFile,
  archiveStateFile,
} from './paths';

export const rawArchiveVersion = 1;

export type ArchivedRunState = Omit<AnalysisRun, 'result'> & {
  version: typeof rawArchiveVersion;
  result: (NonNullable<AnalysisRun['result']> & { reportText: string }) | null;
};

export interface ArchivedBugSnapshot {
  bugId: string;
  serialNumber: string;
  subject?: string;
  descriptionText?: string;
  observedBehavior?: string;
  attachments?: (Pick<BugAttachment, 'filename' | 'mime'> & {
    bytes: number;
    sha256: string;
  })[];
}

export class RawArchiveStateError extends Error {}

const nonblank = z.string().refine((value) => Boolean(value.trim()));
export const attachmentFilename = nonblank.max(255);
const timestamp = z.number().int().nonnegative();
const bytes = z.number().int().nonnegative();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const repoVersion = z.object({
  repoKey: nonblank,
  baseSha: z.string().regex(/^[a-f0-9]{40}$/),
});
const screenshot = z.object({
  filename: nonblank,
  mime: nonblank,
  bytes,
  status: z.enum(['attached', 'described', 'skipped', 'failed']),
  note: z.string().optional(),
  description: z.string().optional(),
});
const evidence = z.object({
  name: nonblank,
  mime: nonblank,
  bytes,
  path: nonblank,
});
const identity = z.object({
  id: z.string().regex(analysisIdPattern),
  serialNumber: nonblank,
});
const state = identity
  .extend({
    version: z.literal(rawArchiveVersion),
    bugId: nonblank,
    subject: nonblank,
    contentHash: sha256,
    status: z.enum(['running', 'success', 'failed', 'cancelled']),
    stage: nonblank,
    stopReason: z
      .enum([
        'TIMEOUT',
        'CANCELLED',
        'ARCHIVE_ERROR',
        'SANDBOX_ERROR',
        'OUTPUT_INVALID',
      ])
      .nullable(),
    errorMessage: z.string().nullable(),
    repoVersions: z.array(repoVersion).min(1),
    screenshots: z.array(screenshot),
    result: BugRcaOutputSchema.safeExtend({
      reportText: nonblank.max(200_000),
    }).nullable(),
    warnings: z.array(z.string()),
    debugDiff: z.string().nullable(),
    debugDiffTruncated: z.boolean(),
    evidence: z.array(evidence),
    sandboxId: z.string().nullable(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .refine((run) => {
    if (run.status === 'running')
      return (
        run.finishedAt === null &&
        run.stopReason === null &&
        run.errorMessage === null
      );
    if (run.finishedAt === null) return false;
    if (run.status === 'success')
      return (
        run.stage === 'done' &&
        run.result !== null &&
        run.stopReason === null &&
        run.errorMessage === null
      );
    if (run.status === 'cancelled') return run.stopReason === 'CANCELLED';
    return run.stopReason !== null && run.stopReason !== 'CANCELLED';
  }) satisfies z.ZodType<ArchivedRunState>;

const snapshot = z.object({
  bugId: nonblank,
  serialNumber: nonblank,
  subject: z.string().optional(),
  descriptionText: z.string().optional(),
  observedBehavior: z.string().optional(),
  attachments: z
    .array(
      z.object({
        filename: attachmentFilename,
        mime: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
        bytes,
        sha256,
      }),
    )
    .optional(),
}) satisfies z.ZodType<ArchivedBugSnapshot>;

export function serializeRunState(run: AnalysisRun): string {
  const value = parseRunState({ ...run, version: rawArchiveVersion }, run.id);
  return JSON.stringify(value, null, 2);
}

export function snapshotContentHash(value: ArchivedBugSnapshot): string {
  return createHash('sha256')
    .update(JSON.stringify(snapshot.parse(value)))
    .digest('hex');
}

export function parseRunState(
  value: unknown,
  analysisId: string,
): ArchivedRunState {
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== rawArchiveVersion
  )
    throw new RawArchiveStateError(
      'Unsupported raw run archive version; use an exporter that supports this version.',
    );
  const result = state.safeParse(value);
  if (!result.success)
    throw new RawArchiveStateError(
      'Invalid raw run state format; check state.json.',
    );
  if (result.data.id !== analysisId)
    throw new RawArchiveStateError(
      'Raw run state does not belong to the current analysis; check the archive directory.',
    );
  return result.data;
}

export async function readRawRunArchive(root: string, analysisId: string) {
  if (!analysisIdPattern.test(analysisId)) throw unavailable();
  const directory = await checkedDirectory(await realpath(root), analysisId);
  const state = parseRunState(
    await readArchiveJson(path.join(directory, archiveStateFile)),
    analysisId,
  );
  return { directory, state };
}

export async function readRawBugSnapshot(
  directory: string,
  owner: Pick<ArchivedRunState, 'bugId' | 'serialNumber' | 'contentHash'>,
): Promise<ArchivedBugSnapshot> {
  const target = await checkedDirectory(directory, archiveEvidenceDirectory);
  const result = snapshot.safeParse(
    await readArchiveJson(path.join(target, archiveSnapshotFile)),
  );
  if (
    !result.success ||
    result.data.bugId !== owner.bugId ||
    result.data.serialNumber !== owner.serialNumber ||
    snapshotContentHash(result.data) !== owner.contentHash
  )
    throw unavailable();
  return result.data;
}
