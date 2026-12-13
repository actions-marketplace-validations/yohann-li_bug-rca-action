import { z } from 'zod';
import type { AnalysisResult } from '../analysis/analysis.types';

/** Maximum line span for a single suspect (endLine - startLine). */
export const BUG_RCA_MAX_SUSPECT_SPAN = 300;

const RepoKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);

/**
 * Require canonical repository-relative paths with forward slashes. Reject absolute paths, drive
 * prefixes, backslashes, surrounding whitespace, and empty, . or .. segments. Reject malformed paths
 * during schema validation so they can be corrected before checking whether the files exist.
 */
function isRepoRelativePath(file: string): boolean {
  if (
    file !== file.trim() ||
    file.startsWith('/') ||
    /^[A-Za-z]:/.test(file) ||
    file.includes('\\')
  ) {
    return false;
  }
  return file
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

export const BugRcaSuspectSchema = z
  .object({
    repo: RepoKeySchema,
    file: z
      .string()
      .min(1)
      .max(500)
      .refine(
        isRepoRelativePath,
        'Must be a repo-relative path using forward slashes',
      ),
    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),
    note: z.string().max(500).optional(),
  })
  .refine(
    (s) => s.endLine >= s.startLine,
    'endLine must not be less than startLine',
  )
  .refine(
    (s) => s.endLine - s.startLine <= BUG_RCA_MAX_SUSPECT_SPAN,
    `Single suspect must not exceed ${BUG_RCA_MAX_SUSPECT_SPAN} lines`,
  );

export const BugRcaApiObservationSchema = z.object({
  method: z.string().max(10),
  path: z.string().max(300),
  /** Observed HTTP status code. */
  httpStatus: z.number().int(),
  bodyCode: z.number().int().nullable(),
  summary: z.string().max(500),
});

/**
 * Final sandbox agent output contract. The host sets screenshotsRead from observed screenshot reads.
 * Preserve new narrative reports as reportText with pending_review status. Structured fields in existing snapshots retain their original values.
 */
export const BugRcaOutputSchema = z
  .object({
    reportText: z.string().min(1).max(200_000).optional(),
    verificationStatus: z.literal('pending_review').optional(),
    category: z.enum([
      'code_defect',
      'requirement_gap',
      'unlocatable',
      'pending_review',
    ]),
    layer: z.enum(['frontend', 'backend', 'unknown']),
    reproduced: z.boolean(),
    screenshotsRead: z.boolean(),
    // Trim first so whitespace-only reasons and evidence count as missing.
    reason: z.string().trim().min(1).max(2000),
    evidence: z.string().trim().min(1).max(4000),
    reproductionSteps: z.array(z.string().max(300)).max(20).default([]),
    apiObservations: z.array(BugRcaApiObservationSchema).max(20).default([]),
    suspects: z.array(BugRcaSuspectSchema).max(10),
    confidence: z.number().min(0).max(1),
    verification: z
      .object({
        expectationReference: z.string().trim().min(1).max(1000),
        counterexample: z.object({
          expected: z.string().trim().min(1).max(1000),
          actual: z.string().trim().min(1).max(1000),
          reference: z.string().trim().min(1).max(1000),
        }),
        mechanism: z.enum(['verified_code', 'hypothesis', 'unknown']),
        causalLocation: BugRcaSuspectSchema.optional(),
        blockingMissing: z.array(z.string().trim().min(1).max(1000)).max(20),
      })
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (
      v.category === 'code_defect' &&
      v.layer === 'frontend' &&
      v.suspects.length === 0
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Frontend code defects must include at least one suspect',
        path: ['suspects'],
      });
    }
  }) satisfies z.ZodType<AnalysisResult>;

/**
 * A screenshot session returns one description per filename.
 * Use the normalized names from the input list without duplicates and return nonempty plain text. Validation failures end the attempt.
 */
export function buildScreenshotDescriptionsSchema(filenames: string[]) {
  const allowed = new Set(filenames);
  return z
    .object({
      screenshots: z
        .array(
          z.object({
            filename: z
              .string()
              .refine(
                (name) => allowed.has(name),
                'Filename is not in the provided screenshot list',
              ),
            text: z.string().trim().min(1),
          }),
        )
        .min(1)
        .max(filenames.length),
    })
    .refine(
      (value) =>
        new Set(value.screenshots.map((item) => item.filename)).size ===
        value.screenshots.length,
      {
        message: 'Duplicate description for the same screenshot',
        path: ['screenshots'],
      },
    );
}

export type ScreenshotDescriptions = z.output<
  ReturnType<typeof buildScreenshotDescriptionsSchema>
>;

/** First schema issue as path and message for correction prompts and errors. */
export function describeFirstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) {
    return 'Unknown issue';
  }
  const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
  return `${where}${issue.message}`;
}
