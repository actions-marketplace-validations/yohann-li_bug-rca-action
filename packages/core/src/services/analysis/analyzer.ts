import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type {
  AnalysisInput,
  AnalysisRun,
  AnalysisStopReason,
  Analyzer,
  BugAttachment,
} from './analysis.types';
import {
  archiveEvidenceDirectory,
  archiveLogsDirectory,
  archiveSnapshotFile,
  archiveStateFile,
} from '../archive/paths';
import {
  attachmentFilename,
  type ArchivedBugSnapshot,
  serializeRunState,
  snapshotContentHash,
} from '../archive/run-state';
import type { RcaConfigPort } from '../contracts/ports';
import { providerSettings } from '../runtime/provider-config.cjs';
import { RunnerStartupError } from '../sandbox/sandbox-transport';
import {
  receiptFile,
  validateWorkflowReproduction,
  workflowReproductionReport,
} from '../runtime/ci-reproduction.cjs';
import {
  resolveExecutionReceiptLinks,
  type ArchivedArtifact,
} from '../runtime/acpx-session-report.cjs';
import {
  BugRcaTrace,
  bugRcaSpan,
  currentBugRcaTrace,
  traceReference,
} from '../diagnostics/trace';
import { createExecutionPolicySnapshot } from '../investigation/execution-policy';
import { loadProjectProfile } from '../investigation/project-profile';
import {
  runBugRcaAcpxWorkflow,
  type BugRcaWorkflowCheckpoint,
} from '../investigation/acpx-workflow';
import { buildBugRcaSourceEvidence } from '../investigation/source-evidence';
import {
  buildBugRcaPrompt,
  buildScreenshotDescribePrompt,
  normalizeScreenshotFilename,
} from '../investigation/prompt';
import { buildScreenshotDescriptionsSchema } from '../investigation/output.schema';
import {
  BugRcaAcpxError,
  BUG_RCA_TOOLS_DISABLED,
  BUG_RCA_SCREENSHOT_PURPOSE,
} from '../investigation/acpx-agent.service';
import type {
  AnalysisAgent,
  AnalysisMaterials,
  AnalysisRuntime,
  AnalysisTarget,
  SandboxHandle,
  SandboxArtifacts,
} from './runtime.types';
import {
  CollectionFailure,
  collectionFailure,
} from '../sandbox/collection-failure';

class AnalysisFailure extends Error {
  constructor(
    readonly reason: AnalysisStopReason,
    message: string,
  ) {
    super(message);
  }
}

const MAX_SCREENSHOT_BYTES = 15 * 1024 * 1024;
const MAX_DIFF_BYTES = 200 * 1024;
const MAX_RUNTIME_EVIDENCE_BYTES = 256 * 1024 * 1024;
const ATOMIC_RENAME_ATTEMPTS = 8;
const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function atomicWriteFile(
  target: string,
  data: string | Uint8Array,
): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, target);
        return;
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String(error.code)
            : '';
        if (
          !TRANSIENT_RENAME_ERRORS.has(code) ||
          attempt + 1 >= ATOMIC_RENAME_ATTEMPTS
        )
          throw error;
        await delay(Math.min(10 * 2 ** attempt, 80));
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

const snapshotSchema = z.object({
  bugId: z.string().trim().min(1).max(250),
  serialNumber: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/),
  subject: z.string().trim().min(1).max(500),
  descriptionText: z.string().max(200_000),
  observedBehavior: z.string().max(200_000).optional(),
  attachments: z
    .array(
      z.object({
        filename: attachmentFilename,
        mime: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
        content: z.instanceof(Uint8Array),
      }),
    )
    .max(5)
    .optional(),
});

const repositorySchema = z.object({
  repoKey: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  baseSha: z.string().regex(/^[0-9a-f]{40}$/),
  branch: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/)
    .refine((branch) => !branch.includes('..') && !branch.includes('//')),
  gitUrl: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine(
      (url) =>
        !Array.from(url).some(
          (character) =>
            character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        ) &&
        (/^(https|ssh|git):\/\/[^\s]+$/i.test(url) ||
          /^[\w.-]+@[\w.-]+:[^\s:]+$/.test(url) ||
          path.isAbsolute(url)),
    ),
  layer: z.enum(['frontend', 'backend']).optional(),
});

export class BugRcaAnalyzer<Client> implements Analyzer {
  constructor(
    private readonly archiveRoot: string,
    private readonly config: RcaConfigPort,
    private readonly runtime: AnalysisRuntime<Client>,
  ) {}

  async analyze(
    input: AnalysisInput,
    { signal }: { signal?: AbortSignal } = {},
  ): Promise<AnalysisRun> {
    const bug = snapshotSchema.parse(input.bugSnapshot);
    const repository = repositorySchema.parse(input.repository);
    const workflowReproduction =
      input.workflowReproduction === undefined
        ? undefined
        : validateWorkflowReproduction(
            structuredClone(input.workflowReproduction),
            {
              repo: bug.bugId.split('#')[0],
              issue: Number(bug.serialNumber),
              commit: repository.baseSha,
            },
          );
    if (
      workflowReproduction &&
      bug.bugId !== `${workflowReproduction.repo}#${workflowReproduction.issue}`
    )
      throw new Error(
        'Workflow reproduction receipt is outside this Bug snapshot.',
      );
    const executionPolicy = createExecutionPolicySnapshot(
      input.executionPolicy,
    );
    let bytes = 0;
    const attachments = (bug.attachments ?? []).map((file) => {
      if (
        !file.content.length ||
        file.content.length > 5 * 1024 * 1024 ||
        (bytes += file.content.length) > MAX_SCREENSHOT_BYTES
      )
        throw new TypeError(
          'Invalid screenshot attachment: provide non-empty images up to 5 MiB each and 15 MiB total',
        );
      return { ...file, content: new Uint8Array(file.content) };
    });

    const id = randomUUID();
    const runDir = path.join(this.archiveRoot, id);
    const evidenceDir = path.join(runDir, archiveEvidenceDirectory);
    const now = Date.now();
    const snapshot = {
      bugId: bug.bugId,
      serialNumber: bug.serialNumber,
      subject: bug.subject,
      descriptionText: bug.descriptionText,
      observedBehavior: bug.observedBehavior,
      attachments: attachments.map(({ filename, mime, content }) => ({
        filename,
        mime,
        bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
      })),
    } satisfies ArchivedBugSnapshot;
    const analysis: AnalysisRun = {
      id,
      bugId: bug.bugId,
      serialNumber: bug.serialNumber,
      subject: bug.subject,
      contentHash: snapshotContentHash(snapshot),
      repoVersions: [
        { repoKey: repository.repoKey, baseSha: repository.baseSha },
      ],
      status: 'running',
      stage: 'preparing',
      stopReason: null,
      errorMessage: null,
      screenshots: [],
      result: null,
      warnings: [],
      debugDiff: null,
      debugDiffTruncated: false,
      evidence: [],
      sandboxId: null,
      startedAt: now,
      finishedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    await mkdir(this.archiveRoot, { recursive: true, mode: 0o700 });
    await mkdir(runDir, { mode: 0o700 });
    await mkdir(evidenceDir, { mode: 0o700 });
    const save = async () => {
      analysis.updatedAt = Date.now();
      const target = path.join(runDir, archiveStateFile);
      try {
        await atomicWriteFile(target, serializeRunState(analysis));
      } catch {
        throw new AnalysisFailure(
          'ARCHIVE_ERROR',
          'Unable to write analysis archive: check directory permissions and disk space',
        );
      }
    };
    const trace = new BugRcaTrace(
      id,
      path.join(runDir, archiveLogsDirectory),
      {
        endpoint: this.config.get<string>('BUG_RCA_OTLP_ENDPOINT')?.trim(),
        project: this.config.get<string>('BUG_RCA_PHOENIX_PROJECT')?.trim(),
        apiKey: this.config.get<string>('BUG_RCA_OTLP_API_KEY')?.trim(),
      },
      path.join(this.archiveRoot, 'replay'),
    );
    const timeoutMs = this.positive('BUG_RCA_TIMEOUT_MS', 1_200_000);
    const deadline = Date.now() + timeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const runSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    const stopped = () =>
      signal?.aborted
        ? new AnalysisFailure('CANCELLED', 'This analysis was cancelled')
        : new AnalysisFailure(
            'TIMEOUT',
            'RCA analysis timed out: check the runtime environment, narrow the scope, and retry',
          );

    return trace.run(async () => {
      const { sandbox: runner, agent } = this.runtime;
      let expired = false;
      let sandbox: SandboxHandle | undefined;
      let activePrompt: Promise<unknown> | undefined;
      let failureReason: AnalysisStopReason = 'ARCHIVE_ERROR';
      const bounded = async <T>(
        operation: () => Promise<T>,
        limit?: number,
      ): Promise<T> => {
        if (runSignal.aborted || Date.now() >= deadline) throw stopped();
        let abort: (() => void) | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            operation(),
            new Promise<never>((_, reject) => {
              abort = () => reject(stopped());
              runSignal.addEventListener('abort', abort, { once: true });
              if (runSignal.aborted) abort();
              if (limit !== undefined)
                timer = setTimeout(() => reject(stopped()), limit);
            }),
          ]);
        } finally {
          if (abort) runSignal.removeEventListener('abort', abort);
          if (timer) clearTimeout(timer);
        }
      };
      const promptAgent: AnalysisAgent<Client>['promptAgentJson'] = (
        ...args
      ) => {
        const pending = agent.promptAgentJson(...args);
        activePrompt = pending;
        void pending.then(
          () => {
            if (activePrompt === pending) activePrompt = undefined;
          },
          () => {
            if (activePrompt === pending) activePrompt = undefined;
          },
        );
        return pending;
      };
      const stage = async (name: string, reason: AnalysisStopReason) => {
        if (runSignal.aborted || Date.now() >= deadline) throw stopped();
        trace.stage(name);
        failureReason = reason;
        analysis.stage = name;
        await save();
      };
      const destroy = async (id: string) => {
        try {
          await bugRcaSpan('sandbox.cleanup', () => runner.destroy(id));
        } catch {
          trace.event('cleanup.failed');
          analysis.warnings.push(
            'Sandbox cleanup failed: inspect the execution environment and remove leftover resources from this run',
          );
        }
      };
      let archiveReport:
        ((artifacts: ArchivedArtifact[]) => Promise<void>) | undefined;
      try {
        const mode =
          this.config.get<string>('BUG_RCA_SEND_SCREENSHOTS') || 'describe';
        if (mode !== 'off' && mode !== 'describe')
          throw new AnalysisFailure(
            'SANDBOX_ERROR',
            'Invalid screenshot mode: set BUG_RCA_SEND_SCREENSHOTS to off or describe',
          );
        await stage('preparing', 'ARCHIVE_ERROR');
        const writeEvidence = async (
          name: string,
          mime: string,
          content: Uint8Array,
        ) => {
          const file = path.join(evidenceDir, name);
          await writeFile(file, content, { mode: 0o600 });
          analysis.evidence.push({
            name,
            mime,
            path: file,
            bytes: content.length,
          });
        };
        await writeEvidence(
          archiveSnapshotFile,
          'application/json',
          Buffer.from(JSON.stringify(snapshot, null, 2)),
        );
        if (workflowReproduction)
          await writeEvidence(
            receiptFile,
            'application/json',
            Buffer.from(JSON.stringify(workflowReproduction, null, 2)),
          );
        const files: BugAttachment[] = [];
        for (const file of attachments) {
          const filename =
            files.length + 1 + '-' + normalizeScreenshotFilename(file.filename);
          await writeEvidence(filename, file.mime, file.content);
          analysis.screenshots.push({
            filename,
            mime: file.mime,
            bytes: file.content.length,
            status: 'attached',
          });
          files.push({ ...file, filename });
        }
        const { repoKey, baseSha } = repository;
        const profilesRoot = this.config
          .get<string>('BUG_RCA_PROJECT_PROFILES_DIR')
          ?.trim();
        const projectProfiles = profilesRoot
          ? [
              loadProjectProfile(
                path.resolve(profilesRoot),
                repoKey,
                baseSha,
                true,
              ),
            ]
          : [];
        if (projectProfiles.length)
          await writeEvidence(
            'project-profiles.json',
            'application/json',
            Buffer.from(JSON.stringify(projectProfiles, null, 2)),
          );
        trace.event('analysis.baseline', { repo: repoKey, baseSha, timeoutMs });
        await stage('starting_sandbox', 'SANDBOX_ERROR');
        const handle = await bounded(() =>
          runner
            .create({
              analysisId: id,
              repository,
              ttlMs: timeoutMs,
              signal: runSignal,
            })
            .then(async (handle) => {
              if (expired || runSignal.aborted) {
                await destroy(handle.sandboxId);
                throw stopped();
              }
              return handle;
            }),
        );
        sandbox = handle;
        analysis.sandboxId = handle.sandboxId;
        if (handle.setup.runner) {
          const { dependencies, imageRepoDigests, ...runnerFields } =
            handle.setup.runner;
          trace.event('sandbox.runner.ready', {
            ...runnerFields,
            dependencies: JSON.stringify(dependencies),
            ...(imageRepoDigests
              ? { imageRepoDigests: JSON.stringify(imageRepoDigests) }
              : {}),
          });
          await writeEvidence(
            'runner.json',
            'application/json',
            Buffer.from(
              JSON.stringify(
                { ...handle.setup.runner, repoKey, baseSha },
                null,
                2,
              ),
            ),
          );
        }
        const provider = providerSettings(
          this.config.get<string>('BUG_RCA_AGENT'),
        );
        const target: AnalysisTarget = {
          signal: runSignal,
          repoVersions: analysis.repoVersions.map(({ repoKey, baseSha }) => ({
            repoKey,
            baseSha,
          })),
          sandboxId: handle.sandboxId,
          directory: handle.workspaceDir,
          model: this.config.get<string>(provider.model)?.trim() || undefined,
          timeoutMs: Math.max(1, deadline - Date.now()),
          transportIdleMs: this.positive('BUG_RCA_TRANSPORT_IDLE_MS', 60_000),
          recoveryTimeoutMs: this.positive(
            'BUG_RCA_RECOVERY_TIMEOUT_MS',
            30_000,
          ),
          maxToolCalls: this.positive('BUG_RCA_MAX_TOOL_CALLS', 1000),
        };
        const client = await bounded(() => agent.createClient(target));
        let screenshotsRead = false;
        if (mode === 'describe' && files.length) {
          await stage('describing_screenshots', 'SANDBOX_ERROR');
          const describeTarget = {
            ...target,
            model:
              provider.agent === 'codex'
                ? target.model
                : this.config
                    .get<string>('BUG_RCA_CLAUDE_SCREENSHOT_MODEL')
                    ?.trim() || target.model,
            timeoutMs: Math.min(
              this.positive('BUG_RCA_SCREENSHOT_TIMEOUT_MS', 180_000),
              deadline - Date.now(),
            ),
          };
          try {
            const session = await bounded(() =>
              agent.createSession(
                client,
                BUG_RCA_SCREENSHOT_PURPOSE,
                describeTarget,
              ),
            );
            const names = files.map((file) => file.filename);
            const raw = await bounded(
              () =>
                promptAgent(
                  client,
                  session,
                  buildScreenshotDescribePrompt(names),
                  BUG_RCA_SCREENSHOT_PURPOSE,
                  { ...BUG_RCA_TOOLS_DISABLED, 'playwright_*': false },
                  {
                    target: describeTarget,
                    files,
                  },
                ),
              describeTarget.timeoutMs,
            );
            const descriptions =
              buildScreenshotDescriptionsSchema(names).parse(raw);
            for (const item of descriptions.screenshots) {
              const screenshot = analysis.screenshots.find(
                (entry) => entry.filename === item.filename,
              )!;
              screenshot.status = 'described';
              const maxChars = this.positive(
                'BUG_RCA_SCREENSHOT_DESC_MAX_CHARS',
                2000,
              );
              screenshot.description =
                item.text.length > maxChars
                  ? `${item.text.slice(0, Math.max(0, maxChars - 1))}…`
                  : item.text;
            }
            screenshotsRead = descriptions.screenshots.length > 0;
          } catch (error) {
            if (runSignal.aborted || Date.now() >= deadline) throw error;
            analysis.warnings.push(
              'Screenshot description failed: fell back to text-only analysis; check the vision model configuration',
            );
            for (const screenshot of analysis.screenshots.filter(
              (entry) => entry.mime,
            )) {
              screenshot.status = 'failed';
              screenshot.note =
                'Vision model failed; screenshot content was not read';
            }
          }
        }
        await stage('analyzing', 'SANDBOX_ERROR');
        if (
          (await bounded(() => runner.status(handle.sandboxId))) !== 'running'
        )
          throw new AnalysisFailure(
            'SANDBOX_ERROR',
            'Sandbox exited or tunnel disconnected: check the sandbox connection and retry',
          );
        const nativeSession = await bounded(() =>
          agent.createSession(client, 'Bug RCA Native Analysis', target),
        );
        currentBugRcaTrace()?.event('workflow.session', {
          session: traceReference(nativeSession),
        });
        const materials = (): AnalysisMaterials => ({
          serialNumber: analysis.serialNumber,
          projectProfiles,
          executionPolicy,
          ...(workflowReproduction ? { workflowReproduction } : {}),
          subject: bug.subject,
          descriptionText: bug.descriptionText,
          screenshotMode: mode,
          screenshots: analysis.screenshots.map(
            ({ filename, status, note, description }) => ({
              filename,
              status,
              note,
              description,
            }),
          ),
          repos: handle.setup.repos.map((entry) => ({
            repoKey: entry.repoKey,
            layer: repository.layer,
            baseSha,
            workspacePath: handle.workspaceDir + '/' + entry.repoKey,
            install: entry.install,
            devServerUrl: entry.devServerUrl,
          })),
        });
        const prompt = () => buildBugRcaPrompt(materials());
        const sourceEvidence = buildBugRcaSourceEvidence(
          [
            bug.subject,
            bug.descriptionText,
            ...analysis.screenshots.flatMap((item) =>
              item.status === 'described' && item.description
                ? [
                    `Screenshot description (model-generated, unverified): ${item.description}`,
                  ]
                : [],
            ),
          ].join('\n'),
          bug.observedBehavior,
        );
        const ask = (text: string): Promise<unknown> => {
          const remaining = deadline - Date.now();
          if (remaining <= 0)
            throw new AnalysisFailure(
              'TIMEOUT',
              'RCA analysis timed out: check the runtime environment, narrow the scope, and retry',
            );
          return bounded(() =>
            promptAgent(
              client,
              nativeSession,
              text,
              'ACP Autonomous Analysis',
              undefined,
              {
                target: {
                  ...target,
                  timeoutMs: remaining,
                },
                acpxAnalysis: true,
                sourceEvidence,
                materials: materials(),
              },
            ),
          );
        };
        const analysisStartedAt = Date.now();
        let checkpointSequence = 0;
        const checkpoint = async (item: BugRcaWorkflowCheckpoint) => {
          const name = `checkpoint-${String(++checkpointSequence).padStart(4, '0')}-analysis.json`;
          const checkpointPath = path.join(evidenceDir, name);
          const content = Buffer.from(
            JSON.stringify(
              {
                analysisId: analysis.id,
                contentHash: analysis.contentHash,
                repoVersions: analysis.repoVersions,
                strategy: 'acpx',
                savedAt: Date.now(),
                ...item,
              },
              null,
              2,
            ),
          );
          // Publish only a complete file; a later role failing never overwrites it.
          await atomicWriteFile(checkpointPath, content);
          analysis.evidence.push({
            name,
            mime: 'application/json',
            bytes: content.length,
            path: checkpointPath,
          });
          await save();
          currentBugRcaTrace()?.event('workflow.checkpoint', {
            stage: item.stage,
            checkpointSequence,
            bytes: content.length,
          });
        };
        const { output, report } = await runBugRcaAcpxWorkflow({
          prompt,
          ask,
          checkpoint,
          stage: (name) => stage(name, 'SANDBOX_ERROR'),
        });
        const comparison = {
          contentHash: analysis.contentHash,
          repoVersions: analysis.repoVersions,
          engine: 'acpx',
          model: target.model ?? null,
          analysisMs: Date.now() - analysisStartedAt,
        };
        archiveReport = async (artifacts) => {
          const text = [
            ...(workflowReproduction
              ? [workflowReproductionReport(workflowReproduction)]
              : []),
            resolveExecutionReceiptLinks(report.text, artifacts),
          ].join('\n\n');
          const reportPath = path.join(evidenceDir, 'report.md');
          const reportContent = Buffer.from(text);
          await atomicWriteFile(reportPath, reportContent);
          analysis.evidence.push({
            name: 'report.md',
            mime: 'text/markdown',
            bytes: reportContent.length,
            path: reportPath,
          });
          await writeEvidence(
            'workflow.json',
            'application/json',
            Buffer.from(
              JSON.stringify(
                { ...report, text, strategy: 'acpx', comparison },
                null,
                2,
              ),
            ),
          );
          analysis.result = { ...output, reportText: text, screenshotsRead };
        };
        await stage('collecting', 'SANDBOX_ERROR');
        analysis.status = 'success';
        analysis.stage = 'done';
        analysis.stopReason = null;
        analysis.errorMessage = null;
      } catch (error) {
        expired = true;
        analysis.status = signal?.aborted ? 'cancelled' : 'failed';
        analysis.stopReason = signal?.aborted
          ? 'CANCELLED'
          : error instanceof AnalysisFailure
            ? error.reason
            : failureReason;
        if (!signal?.aborted && error instanceof BugRcaAcpxError) {
          if (error.code === 'TIMEOUT') analysis.stopReason = 'TIMEOUT';
          if (error.code === 'OUTPUT_INVALID')
            analysis.stopReason = 'OUTPUT_INVALID';
        }
        analysis.errorMessage = signal?.aborted
          ? stopped().message
          : error instanceof AnalysisFailure
            ? error.message
            : error instanceof RunnerStartupError
              ? error.message
              : error instanceof BugRcaAcpxError
                ? `RCA failed during stage ${analysis.stage} (${error.code}): ${error.message}`
                : `RCA failed during stage ${analysis.stage}: check the input, archive path, and sandbox configuration, then retry`;
      } finally {
        expired = true;
        if (activePrompt)
          await Promise.race([
            activePrompt.catch(() => undefined),
            delay(35_000, undefined, { ref: false }),
          ]);
        let retainDiagnostics = false;
        const archivedArtifacts: ArchivedArtifact[] = [];
        if (sandbox) {
          // Capture is flushed when native processes stop. Preserve browser data
          // on success, model failure and timeout, before deleting the workspace.
          let collectionTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const artifacts = await Promise.race([
              runner.collect(sandbox.sandboxId, {
                maxDiffBytes: MAX_DIFF_BYTES,
                maxEvidenceFiles: 200,
                maxEvidenceBytes: MAX_RUNTIME_EVIDENCE_BYTES,
              }),
              new Promise<never>((_, reject) => {
                collectionTimer = setTimeout(
                  () => reject(new CollectionFailure('deadline', 'timeout')),
                  180000,
                );
              }),
            ]);
            await this.persistArtifacts(
              analysis,
              evidenceDir,
              artifacts,
              archivedArtifacts,
            );
            if (artifacts.collection) {
              analysis.warnings.push(...artifacts.collection.warnings);
              if (!artifacts.collection.complete) retainDiagnostics = true;
            }
          } catch (error) {
            retainDiagnostics = true;
            const failure = collectionFailure(error, 'collect');
            currentBugRcaTrace()?.event('sandbox.collection.failed', {
              operation: failure.operation,
              kind: failure.kind,
              file: failure.file,
              exitCode: failure.exitCode,
            });
            analysis.warnings.push(failure.message);
            analysis.warnings.push(
              'Browser and runtime evidence archival failed: requested preservation of this run sandbox and volumes; check collected files, SSH, and disk space to recover',
            );
            if (analysis.status === 'success') {
              analysis.status = 'failed';
              analysis.stage = 'collecting';
              analysis.stopReason = 'SANDBOX_ERROR';
              analysis.errorMessage =
                'Analysis report was generated, but runtime evidence archival did not complete: recover this run evidence before review';
            }
          } finally {
            if (collectionTimer) clearTimeout(collectionTimer);
          }
          try {
            const diagnostics = await agent.collectDiagnostics({
              sandboxId: sandbox.sandboxId,
              directory: sandbox.workspaceDir,
            });
            retainDiagnostics ||=
              diagnostics.supported && !diagnostics.transferred;
            if (!diagnostics.supported || !diagnostics.complete)
              analysis.warnings.push(
                'Model diagnostics archival is incomplete or unsupported by the current engine: inspect diagnostics events in this run trace; do not treat missing logs as non-execution',
              );
          } catch {
            retainDiagnostics = true;
            currentBugRcaTrace()?.event('diagnostics.failed');
            analysis.warnings.push(
              'Model diagnostics archival failed: check SSH, log directory permissions, and disk space; resources for this run were preserved for recovery and archival is not complete',
            );
          }
        }
        try {
          await archiveReport?.(archivedArtifacts);
        } catch {
          analysis.warnings.push(
            'Final report archival failed: check directory permissions and disk space',
          );
          if (analysis.status === 'success') {
            analysis.status = 'failed';
            analysis.stage = 'collecting';
            analysis.stopReason = 'ARCHIVE_ERROR';
            analysis.errorMessage =
              'Final report archival failed: check directory permissions and disk space';
          }
        }
        if (analysis.status === 'success' && retainDiagnostics) {
          analysis.status = 'failed';
          analysis.stage = 'collecting';
          analysis.stopReason = 'SANDBOX_ERROR';
          analysis.errorMessage =
            'Analysis report was generated, but session or runtime evidence was not completely archived: recover this run evidence before review';
        }
        trace.event('analysis.result', {
          status: analysis.status,
          stopReason: analysis.stopReason,
        });
        trace.snapshot(
          analysis.status === 'success'
            ? 'success'
            : (analysis.stopReason ?? 'failed'),
        );
        if (sandbox && retainDiagnostics) {
          if (!runner.retainDiagnostics) {
            trace?.event('diagnostics.retention_unsupported');
            analysis.warnings.push(
              `Runner does not support diagnostics retention; ${sandbox.sandboxId} was not deleted automatically: inspect the remote host, recover records, and finish archiving`,
            );
          } else
            try {
              const disposition = await runner.retainDiagnostics(
                sandbox.sandboxId,
              );
              if (disposition === 'removed') {
                trace?.event('diagnostics.sandbox_removed');
                analysis.warnings.push(
                  'Diagnostics transfer did not finish; the temporary sandbox using subscription credentials was cleaned up.',
                );
              } else {
                trace?.event('diagnostics.retained');
                analysis.warnings.push(
                  `Diagnostics transfer did not finish; sandbox ${sandbox.sandboxId} and its volumes were stopped and preserved; clean them up explicitly after confirming recovery`,
                );
              }
            } catch {
              trace?.event('diagnostics.retention_failed');
              analysis.warnings.push(
                `Diagnostics retention failed; ${sandbox.sandboxId} was not deleted automatically: inspect remote state and retention markers immediately, then recover the archive`,
              );
            }
        } else if (sandbox) {
          await destroy(sandbox.sandboxId);
        }
        analysis.finishedAt = Date.now();
        await save();
        trace?.event('analysis.persisted', { status: analysis.status });
      }
      return analysis;
    });
  }

  private positive(key: string, fallback: number): number {
    const value = Number(this.config.get(key));
    return Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647
      ? value
      : fallback;
  }

  private async persistArtifacts(
    analysis: AnalysisRun,
    directory: string,
    artifacts: SandboxArtifacts,
    mapping: ArchivedArtifact[],
  ): Promise<void> {
    await mkdir(directory, { recursive: true });
    const diff = Buffer.from(
      artifacts.diffs.map((item) => item.diff).join('\n'),
    );
    analysis.debugDiff = diff.subarray(0, MAX_DIFF_BYTES).toString('utf8');
    while (Buffer.byteLength(analysis.debugDiff) > MAX_DIFF_BYTES)
      analysis.debugDiff = analysis.debugDiff.slice(0, -1);
    analysis.debugDiffTruncated =
      diff.length > MAX_DIFF_BYTES ||
      artifacts.diffs.some(
        (item) => item.truncated || item.bytes > MAX_DIFF_BYTES,
      );
    for (const [index, item] of artifacts.evidence.entries()) {
      const name = `evidence-${index + 1}-${path.basename(item.name).replace(/[^A-Za-z0-9._-]/g, '_')}`;
      const evidencePath = path.join(directory, name);
      await writeFile(evidencePath, item.content, { mode: 0o600 });
      analysis.evidence.push({
        name,
        mime: item.mime,
        bytes: item.content.length,
        path: evidencePath,
      });
      mapping.push({
        source: item.name,
        archivedAs: name,
        bytes: item.content.length,
        sha256: createHash('sha256').update(item.content).digest('hex'),
      });
    }
    const name = 'runtime-evidence-index.json';
    const content = Buffer.from(
      JSON.stringify(
        {
          analysisId: analysis.id,
          artifacts: mapping,
          collection: artifacts.collection ?? null,
        },
        null,
        2,
      ),
    );
    const file = path.join(directory, name);
    await writeFile(file, content, { mode: 0o600 });
    analysis.evidence.push({
      name,
      path: file,
      mime: 'application/json',
      bytes: content.length,
    });
  }
}
