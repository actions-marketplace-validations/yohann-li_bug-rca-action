import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { ExecutionPolicy } from '../analysis/analysis.types';
import type { ExecutionPolicySnapshot } from '../analysis/runtime.types';

const dimensions = z
  .record(
    z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/),
    z.array(z.string().min(1).max(1000)).min(1).max(100),
  )
  .refine(
    (value) => Object.keys(value).length > 0 && Object.keys(value).length <= 12,
  );
const planFields = {
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  repoKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  baseSha: z.string().regex(/^[a-f0-9]{40}$/),
  coverage: dimensions,
  files: z
    .array(
      z.strictObject({
        file: z
          .string()
          .max(256)
          .regex(
            /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/,
          ),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .min(1)
    .max(50),
};
export const TestSelectionSchema = z
  .strictObject({
    allowed: dimensions,
    maxExecutions: z.number().int().min(0).max(1000).optional(),
    reviewOriginalArtifacts: z
      .array(
        z.strictObject({
          file: z
            .string()
            .max(256)
            .regex(/^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .min(1)
      .max(8)
      .refine(
        (files) => new Set(files.map(({ file }) => file)).size === files.length,
      )
      .optional(),
    plans: z
      .array(
        z.union([
          z.strictObject({
            ...planFields,
            script: z
              .string()
              .min(1)
              .max(65536)
              .refine((value) => Buffer.byteLength(value) <= 65536),
            scriptSha256: z.string().regex(/^[a-f0-9]{64}$/),
          }),
          z.strictObject({
            ...planFields,
            command: z.strictObject({
              executable: z
                .string()
                .max(4096)
                .refine((value) => path.isAbsolute(value)),
              entry: planFields.files.element.shape.file,
              args: z
                .array(
                  z
                    .string()
                    .max(1024)
                    .regex(/^[^\r\n\0]*$/),
                )
                .max(24),
              timeoutMs: z.number().int().min(1).max(600000),
            }),
          }),
        ]),
      )
      .max(8),
  })
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    for (const plan of value.plans) {
      if (
        ids.has(plan.id) ||
        ('script' in plan
          ? createHash('sha256').update(plan.script).digest('hex') !==
            plan.scriptSha256
          : !plan.files.some((file) => file.file === plan.command.entry))
      )
        ctx.addIssue({
          code: 'custom',
          message:
            'Duplicate plan ID, script hash mismatch or missing command entry',
        });
      ids.add(plan.id);
      if (new Set(plan.files.map((f) => f.file)).size !== plan.files.length)
        ctx.addIssue({ code: 'custom', message: 'Duplicate test input file' });
    }
  });

/** Operator input, never derived from Bug text or model claims. */
export const ExecutionPolicySchema = z.strictObject({
  enforcement: z.enum(['recorded', 'enforced']),
  maxCheckMs: z.number().int().min(1).max(600000),
  constraints: z.array(z.string().trim().min(1).max(2000)).max(40).optional(),
  testSelection: TestSelectionSchema.optional(),
}) satisfies z.ZodType<ExecutionPolicy>;
export function createExecutionPolicySnapshot(
  value: unknown,
): ExecutionPolicySnapshot {
  const parsed = ExecutionPolicySchema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      'Invalid execution policy: operator must configure executionPolicy with required enforcement and maxCheckMs, and optional constraints and testSelection',
    );
  const {
    enforcement,
    maxCheckMs,
    constraints = [],
    testSelection,
  } = parsed.data;
  const policy: ExecutionPolicySnapshot['policy'] = {
    schemaVersion: 1,
    enforcement,
    maxCheckMs,
    constraints,
    ...(testSelection === undefined ? {} : { testSelection }),
  };
  const sha256 = createHash('sha256')
    .update(JSON.stringify(policy))
    .digest('hex');
  return { policyRef: 'execution-policy:' + sha256, sha256, policy };
}
