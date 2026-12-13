import { randomUUID } from 'node:crypto';
import type {
  AnalysisAgent,
  AnalysisPromptOptions,
  AnalysisTarget,
} from '../analysis/runtime.types';
import { bugRcaSpan, currentBugRcaTrace } from '../diagnostics/trace';
import {
  collectSandboxDiagnostics,
  type RunnerBackend,
  SandboxTransportError,
} from '../sandbox/sandbox-transport';
import {
  AcpxSessionsError,
  runAcpxScreenshotDescribe,
  runAcpxSessions,
} from '../sessions/acpx-sessions';

export const BUG_RCA_SCREENSHOT_PURPOSE = 'screenshot-description';
export const BUG_RCA_TOOLS_DISABLED = { '*': false };

export class BugRcaAcpxError extends Error {
  constructor(
    readonly code:
      | 'REQUEST_FAILED'
      | 'TRANSPORT_LOST'
      | 'TIMEOUT'
      | 'REJECTED'
      | 'MODEL_ERROR'
      | 'OUTPUT_INVALID',
    message: string,
    readonly budgetKind?: 'tools' | 'time',
  ) {
    super(message);
  }
}

type Client = {
  allocations: Map<string, string>;
  analysisStarted: boolean;
};

export class BugRcaAcpxService implements AnalysisAgent<Client> {
  constructor(private readonly backend: RunnerBackend) {}

  private validate(target: AnalysisTarget) {
    this.backend.validateTarget(target);
    for (const key of [
      'timeoutMs',
      'transportIdleMs',
      'recoveryTimeoutMs',
      'maxToolCalls',
    ] as const) {
      const value = target[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
        throw new TypeError(
          `Invalid ACP ${key}: configure a positive integer.`,
        );
    }
  }

  collectDiagnostics(target: AnalysisTarget) {
    this.validate(target);
    return collectSandboxDiagnostics(this.backend.createInvoker(target));
  }

  async createClient(target?: AnalysisTarget): Promise<Client> {
    if (!target)
      throw new TypeError(
        'Missing sandbox for RCA connection: create a dedicated sandbox first',
      );
    this.validate(target);
    currentBugRcaTrace()?.event('agent.selected', { engine: 'acpx' });
    return Promise.resolve({ allocations: new Map(), analysisStarted: false });
  }

  async createSession(
    client: Client,
    title: string,
    target?: AnalysisTarget,
  ): Promise<string> {
    if (!target)
      throw new TypeError(
        'Missing sandbox for RCA session: pass the dedicated sandbox for this run',
      );
    this.validate(target);
    const key = target.sandboxId + ':' + title;
    const id = client.allocations.get(key) ?? randomUUID();
    client.allocations.set(key, id);
    return Promise.resolve(id);
  }

  async promptAgentJson(
    client: Client,
    sessionId: string,
    prompt: string,
    _context: string,
    tools?: Record<string, boolean>,
    options?: AnalysisPromptOptions,
  ): Promise<unknown> {
    const target = options?.target;
    if (!target)
      throw new TypeError(
        'Missing sandbox for RCA request: pass the dedicated sandbox for this run',
      );
    if (tools?.['*'] !== false && options.acpxAnalysis !== true)
      throw new TypeError('Use the ACP analysis entry point');
    this.validate(target);
    const request = {
      ...target,
      sessionId,
      prompt,
      timeoutMs: target.timeoutMs ?? 1_200_000,
    };
    const files = options?.files ?? [];
    return bugRcaSpan('model.prompt', async () => {
      try {
        if (client.analysisStarted)
          throw new BugRcaAcpxError(
            'REQUEST_FAILED',
            'This ACP analysis has already started. Start a new bug investigation and retry.',
          );
        if (options?.acpxAnalysis && tools?.['*'] !== false) {
          if (files.length)
            throw new BugRcaAcpxError(
              'REJECTED',
              'The ACP analysis entry point accepts text only. Run standalone screenshot description first.',
            );
          if (!target.repoVersions)
            throw new BugRcaAcpxError(
              'REJECTED',
              'Missing pinned source versions. Pin repository revisions through the RCA pipeline and retry.',
            );
          client.analysisStarted = true;
          return await runAcpxSessions(this.backend.createInvoker(target), {
            ...request,
            repoVersions: target.repoVersions,
            sourceEvidence: options.sourceEvidence,
            materials: options.materials,
          });
        }
        if (options?.acpxAnalysis || tools?.['*'] !== false)
          throw new BugRcaAcpxError(
            'REQUEST_FAILED',
            'Use either the ACP analysis entry point or the tools-disabled screenshot description entry point.',
          );
        const attachments = files.map((file) => {
          if (
            !/^image\/(?:png|jpeg|gif|webp)$/.test(file.mime) ||
            !(file.content instanceof Uint8Array) ||
            !file.content.length
          )
            throw new BugRcaAcpxError(
              'REJECTED',
              'Invalid screenshot format. Provide non-empty PNG, JPEG, GIF, or WebP image bytes.',
            );
          return {
            mediaType: file.mime,
            data: Buffer.from(file.content).toString('base64'),
          };
        });
        const text = await runAcpxScreenshotDescribe(
          this.backend.createInvoker(target),
          {
            ...request,
            attachments,
          },
        );
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new BugRcaAcpxError(
            'OUTPUT_INVALID',
            'Screenshot description did not return valid JSON. Check the vision model output and retry.',
          );
        }
      } catch (error) {
        if (error instanceof AcpxSessionsError)
          throw new BugRcaAcpxError(error.code, error.message);
        if (error instanceof SandboxTransportError)
          throw new BugRcaAcpxError(
            'TRANSPORT_LOST',
            'ACP sandbox transport or cancellation was not confirmed. Check the runtime backend and archive, then retry.',
          );
        throw error;
      }
    });
  }
}
