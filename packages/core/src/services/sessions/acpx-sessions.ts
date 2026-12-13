import { createHash, randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import path from 'node:path';
import {
  cancelSandboxInvocation,
  type RunnerInvoker,
  streamSandboxInvocation,
} from '../sandbox/sandbox-transport';
import type {
  AnalysisMaterials,
  AnalysisSourceEvidence,
} from '../analysis/runtime.types';
import { buildBugRcaTaskDocuments } from '../investigation/prompt';
import { currentBugRcaTrace, traceReference } from '../diagnostics/trace';
import { validateAcpxSessionManifest } from './acpx-manifest';
import { AcpxReplay } from './acpx-replay';

export class AcpxSessionsError extends Error {
  constructor(
    readonly code:
      'TIMEOUT' | 'OUTPUT_INVALID' | 'REQUEST_FAILED' | 'MODEL_ERROR',
    message: string,
  ) {
    super(message);
  }
}

type Invocation = {
  sessionId: string;
  prompt: string;
  model?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  transportIdleMs?: number;
  recoveryTimeoutMs?: number;
};

function invalidOutput() {
  return new AcpxSessionsError(
    'OUTPUT_INVALID',
    'ACP session output or execution audit is invalid. Check the adapter output, session state, and final report in the archive.',
  );
}

function executionFailure(reason: unknown) {
  switch (reason) {
    case 'global_timeout':
      return new AcpxSessionsError(
        'TIMEOUT',
        'ACP analysis exceeded the global deadline. Narrow the investigation scope and retry.',
      );
    case 'final_report_invalid':
      return invalidOutput();
    case 'screenshot_tool_call':
      return new AcpxSessionsError(
        'MODEL_ERROR',
        'Screenshot description attempted to call a tool. Check the ACP adapter and vision model configuration.',
      );
    case 'tool_limit':
      return new AcpxSessionsError(
        'REQUEST_FAILED',
        'ACP tool calls exceeded the global budget. Narrow the scope or adjust BUG_RCA_MAX_TOOL_CALLS.',
      );
    default:
      return new AcpxSessionsError(
        'REQUEST_FAILED',
        'ACP session did not complete. Check the sandbox ACP adapter, model configuration, and diagnostic archive.',
      );
  }
}

async function invoke(
  invoker: RunnerInvoker,
  request: Invocation,
  mode: 'analysis' | 'screenshot',
  task: Record<string, unknown>,
  validate: (row: Record<string, unknown>) => string,
) {
  const invocation = randomUUID();
  const deadline = Date.now() + request.timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  const decoder = new StringDecoder('utf8');
  const trace = currentBugRcaTrace();
  const replayDirectory = trace?.replayRunsDirectory;
  const replay =
    trace && replayDirectory && mode === 'analysis'
      ? new AcpxReplay(trace.analysisId, invocation)
      : undefined;
  const session = traceReference(request.sessionId);
  let pending = '';
  let text: string | undefined;
  let completed = false;
  let timedOut = false;
  const consume = (value: string) => {
    pending += value;
    let end: number;
    while ((end = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      if (!line.trim()) continue;
      if (line.length > 2 * 1024 * 1024) throw invalidOutput();
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
        throw invalidOutput();
      const row = parsed as Record<string, unknown>;
      if (row.type === 'sessions.replay') {
        replay?.observe(row.replay);
        continue;
      }
      if (row.type === 'sessions.failure' || row.type === 'screenshot.failure')
        throw executionFailure(row.reason);
      if (
        row.type ===
        (mode === 'analysis' ? 'sessions.result' : 'screenshot.result')
      ) {
        if (text !== undefined) throw invalidOutput();
        text = validate(row);
        if (mode === 'analysis') {
          const manifest = row.sessionManifest as { invocationId: string };
          if (manifest.invocationId !== invocation) throw invalidOutput();
          const browser = row.browserVerification as
            { failed?: number; pending?: number } | undefined;
          if ((browser?.failed ?? 0) > 0 || (browser?.pending ?? 0) > 0)
            trace?.event('sessions.browser_limitation', {
              session,
              failed: browser?.failed ?? 0,
              pending: browser?.pending ?? 0,
            });
        }
      }
      trace?.event('sessions.progress', {
        session,
        event: typeof row.type === 'string' ? row.type.slice(0, 64) : 'unknown',
        tools: typeof row.toolCalls === 'number' ? row.toolCalls : null,
        complete: text !== undefined,
      });
    }
    if (pending.length > 2 * 1024 * 1024) throw invalidOutput();
  };
  try {
    const code = await streamSandboxInvocation(
      invoker,
      {
        mode: mode === 'analysis' ? 'acpx-sessions' : 'acpx-screenshot',
        role: mode,
        invocation,
        input: JSON.stringify({
          ...task,
          mode,
          invocationId: invocation,
          ...(replay && { captureReplay: true }),
          archiveScope: trace && {
            analysisId: trace.analysisId,
            traceId: trace.traceId,
          },
          deadline,
          prompt: request.prompt,
          model: request.model,
        }),
        deadline,
        transportIdleMs: request.transportIdleMs ?? 60_000,
        recoveryTimeoutMs: request.recoveryTimeoutMs ?? 30_000,
        signal: request.signal
          ? AbortSignal.any([request.signal, controller.signal])
          : controller.signal,
      },
      (chunk) => {
        consume(decoder.write(chunk));
        return Promise.resolve();
      },
      (state, cursor) =>
        trace?.event('cli.transport', { session, state, cursor }),
    );
    consume(decoder.end());
    if (pending.trim()) throw invalidOutput();
    if (code !== 0 || text === undefined)
      throw executionFailure(
        code === 124 || code === 137 ? 'global_timeout' : undefined,
      );
    completed = true;
    return text;
  } catch (error) {
    controller.abort();
    timedOut = error instanceof AcpxSessionsError && error.code === 'TIMEOUT';
    await cancelSandboxInvocation(invoker, invocation);
    if (Date.now() >= deadline) {
      timedOut = true;
      throw executionFailure('global_timeout');
    }
    if (error instanceof SyntaxError) throw invalidOutput();
    throw error;
  } finally {
    clearTimeout(timer);
    if (replay && replayDirectory) {
      try {
        const directory = await replay.publish(
          replayDirectory,
          completed
            ? 'completed'
            : timedOut || Date.now() >= deadline
              ? 'timed_out'
              : 'failed',
          request.signal?.aborted,
        );
        trace?.event('replay.saved', { runId: path.basename(directory) });
      } catch {
        trace?.event('replay.write_failed');
        console.warn(
          'Failed to write ACP Replay bundle; check archive directory permissions and disk space.',
        );
      }
    }
  }
}

export function runAcpxSessions(
  invoker: RunnerInvoker,
  request: Invocation & {
    sourceEvidence?: AnalysisSourceEvidence;
    materials?: AnalysisMaterials;
    repoVersions: { repoKey: string; baseSha: string }[];
    maxToolCalls?: number;
    claudeEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  },
) {
  const analysisId = currentBugRcaTrace()?.analysisId ?? randomUUID();
  const {
    executionPolicy,
    projectProfiles = [],
    ...materials
  } = request.materials ?? {};
  const maxToolCalls = request.maxToolCalls ?? 1000;
  return invoke(
    invoker,
    request,
    'analysis',
    {
      analysisId,
      repoVersions: request.repoVersions,
      sourceEvidence: request.sourceEvidence,
      maxToolCalls,
      executionPolicy,
      projectProfiles,
      materials: request.materials ? materials : undefined,
      claudeEffort: request.claudeEffort,
      taskDocuments: buildBugRcaTaskDocuments(),
    },
    (row) => {
      const manifest = row.sessionManifest;
      if (
        row.runtime !== 'acpx' ||
        row.termination !== 'invocation_group_stopped' ||
        row.resourcesAudited !== true ||
        typeof row.toolCalls !== 'number' ||
        !Number.isSafeInteger(row.toolCalls) ||
        row.toolCalls < 0 ||
        row.toolCalls > maxToolCalls ||
        !validateAcpxSessionManifest(manifest) ||
        manifest.analysisId !== analysisId ||
        manifest.sessions[0]?.status !== 'idle' ||
        typeof row.report !== 'string' ||
        !row.report.trim() ||
        row.report.length > 200_000 ||
        row.reportSource !== 'host-assembly-v1' ||
        row.reportSha256 !==
          createHash('sha256').update(row.report).digest('hex')
      )
        throw invalidOutput();
      return row.report;
    },
  );
}

export function runAcpxScreenshotDescribe(
  invoker: RunnerInvoker,
  request: Invocation & { attachments: { mediaType: string; data: string }[] },
) {
  return invoke(
    invoker,
    request,
    'screenshot',
    { attachments: request.attachments },
    (row) => {
      if (
        typeof row.sessionId !== 'string' ||
        !row.sessionId.trim() ||
        row.toolCalls !== 0 ||
        typeof row.text !== 'string' ||
        !row.text.trim() ||
        row.text.length > 200_000
      )
        throw invalidOutput();
      return row.text;
    },
  );
}
