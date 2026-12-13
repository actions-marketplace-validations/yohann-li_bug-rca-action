import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { z } from 'zod';
import type {
  AnalysisRepository,
  ExecutionPolicy,
} from '../analysis/analysis.types';
import {
  commandFile,
  git,
  pinnedFile,
  projectDefinition,
} from '../runtime/ci-project.cjs';
import { createExecutionPolicySnapshot } from './execution-policy';

const catalog = '.ci/rca-plans.json';
const catalogSchema = z.strictObject({
  allowed: z.record(z.string(), z.array(z.string())),
  maxExecutions: z.number().int().min(1).max(20),
  plans: z
    .array(
      z.strictObject({
        id: z.string(),
        coverage: z.record(z.string(), z.array(z.string())),
        files: z.array(z.string()).max(47),
        timeoutMs: z.number().int().min(1).max(600000),
        args: z.array(z.string()).max(24).default([]),
      }),
    )
    .min(1)
    .max(8),
});

/** Read operator configuration at the Action's fixed, local checkout. */
export function loadProjectTestPolicy(
  directory: string,
  { repoKey, baseSha }: Pick<AnalysisRepository, 'repoKey' | 'baseSha'>,
  searchPath: string,
  maxCheckMs: number,
): ExecutionPolicy {
  if (process.platform !== 'linux')
    throw new Error(
      'Action local-process project execution requires Linux or WSL2.',
    );
  const cwd = realpathSync(directory);
  const env = {
    PATH: searchPath,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
  if (git(cwd, env, 'rev-parse', 'HEAD') !== baseSha)
    throw new Error('Project plans require the fixed workflow commit.');
  const { test } = projectDefinition(cwd, env);
  const input = catalogSchema.parse(
    JSON.parse(pinnedFile(cwd, env, catalog, 65536).contents.toString()),
  );
  const plans = input.plans.map(({ id, files, coverage, args, timeoutMs }) => {
    if (timeoutMs > maxCheckMs)
      throw new Error('Project test plan exceeds maxCheckMs: ' + id);
    return {
      id,
      repoKey,
      baseSha,
      coverage,
      files: [...new Set([commandFile, catalog, test.entry, ...files])].map(
        (file) => ({
          file,
          sha256: createHash('sha256')
            .update(pinnedFile(cwd, env, file, 2097152).contents)
            .digest('hex'),
        }),
      ),
      command: {
        executable: test.executable,
        entry: test.entry,
        args: [...test.args, ...args],
        timeoutMs,
      },
    };
  });
  const policy: ExecutionPolicy = {
    enforcement: 'enforced',
    maxCheckMs,
    testSelection: { ...input, plans },
  };
  createExecutionPolicySnapshot(policy);
  return policy;
}
