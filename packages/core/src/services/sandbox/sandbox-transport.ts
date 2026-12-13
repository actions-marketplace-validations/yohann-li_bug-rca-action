import { validAgent } from '../runtime/provider-config.cjs';
import { setTimeout as delay } from 'node:timers/promises';
import { SshRemoteError } from './ssh-remote';
import type { DockerCommandRemote } from './docker-command-remote';
import type {
  AnalysisTarget,
  SandboxSetupReport,
} from '../analysis/runtime.types';
import { dockerRunnerCliPath } from './runtime-assets';
import { currentBugRcaTrace, traceReference } from '../diagnostics/trace';
import { runnerProtocol } from '../runtime/runner-readiness.cjs';

const maxInvocationBytes = 64 * 1024 * 1024;
const maxTraceBytes = 2 * maxInvocationBytes;

export type RunnerOperation =
  'probe' | 'start' | 'read' | 'cancel' | 'diagnostics' | 'list-diagnostics';

export interface RunnerInvoker {
  execRunner(
    operation: RunnerOperation,
    stdin: Buffer,
    options: RunnerOptions,
  ): Promise<{ stdout: string }>;
}

export interface RunnerOptions {
  timeoutMs: number;
  maxBuffer: number;
}

export interface RunnerBackend {
  validateTarget(target: AnalysisTarget): void;
  createInvoker(target: AnalysisTarget): RunnerInvoker;
}

export class RunnerStartupError extends Error {}

export async function probeRunner(
  invoker: RunnerInvoker,
  timeoutMs: number,
): Promise<NonNullable<SandboxSetupReport['runner']>> {
  const { stdout } = await invoker.execRunner(
    'probe',
    Buffer.from(JSON.stringify({ protocol: runnerProtocol })),
    { timeoutMs, maxBuffer: 8192 },
  );
  const messages: Record<string, string> = {
    protocol:
      'Runner protocol mismatch. Rebuild and install the complete core Runner.',
    node: 'Runner requires Node.js 24. Select Node.js 24 for the RCA runtime.',
    acpx_runtime:
      'Runner cannot load acpx/runtime. Install a complete release of acpx in the Runner environment.',
    adapter:
      'Runner ACP initialization failed. Verify the selected ACP adapter and its provider CLI installation.',
  };
  const invalid = () => new RunnerStartupError(messages.protocol);
  let packet: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw invalid();
    packet = parsed as Record<string, unknown>;
  } catch {
    throw invalid();
  }
  if (
    packet.ready === false &&
    typeof packet.code === 'string' &&
    Object.hasOwn(messages, packet.code)
  )
    throw new RunnerStartupError(messages[packet.code]);
  const { ready, protocol, node, agent, adapter, dependencies, sha256 } =
    packet;
  if (
    ready !== true ||
    protocol !== runnerProtocol ||
    typeof node !== 'string' ||
    !/^v24\.\d+\.\d+$/.test(node) ||
    !validAgent(agent) ||
    (adapter !== 'official' && adapter !== 'configured') ||
    typeof sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    !dependencies ||
    typeof dependencies !== 'object' ||
    Array.isArray(dependencies) ||
    !Object.hasOwn(dependencies, 'acpx') ||
    !Object.entries(dependencies).every(
      ([name, version]) =>
        /^(?:@[\w-]+\/)?[\w-]+$/.test(name) &&
        typeof version === 'string' &&
        /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version),
    )
  )
    throw invalid();
  return {
    protocol,
    node,
    agent,
    adapter,
    dependencies: dependencies as Record<string, string>,
    sha256,
  };
}

type DockerRemote = Pick<DockerCommandRemote, 'dockerBin' | 'exec'>;

export function createDockerRunnerInvoker(
  remote: DockerRemote,
  sandboxId: string,
): RunnerInvoker {
  return {
    async execRunner(operation, stdin, options) {
      try {
        return await remote.exec(
          [
            remote.dockerBin,
            'exec',
            '-i',
            sandboxId,
            'node',
            dockerRunnerCliPath,
            operation,
            '--workspace',
            '/workspace',
            '--runtime-modules-dir',
            '/opt/rca/acpx',
          ],
          { ...options, stdin },
        );
      } catch (error) {
        if (
          error instanceof SshRemoteError &&
          error.exitCode !== 255 &&
          /No such (?:container|object)|container .* is not running/i.test(
            error.stderr,
          )
        )
          throw new SandboxTransportError(
            'sandbox no longer running',
            'sandbox_unavailable',
          );
        throw error;
      }
    },
  };
}

export function createDockerRunnerBackend(remote: DockerRemote): RunnerBackend {
  return {
    validateTarget(target) {
      if (
        !/^bug-rca-[a-z0-9-]{1,64}$/i.test(target.sandboxId) ||
        target.directory !== '/workspace'
      )
        throw new TypeError(
          'Invalid RCA sandbox target: create a dedicated bug-rca sandbox and specify /workspace.',
        );
    },
    createInvoker(target) {
      return createDockerRunnerInvoker(remote, target.sandboxId);
    },
  };
}

export class SandboxTransportError extends Error {
  constructor(
    message: string,
    readonly reason:
      'transport_failure' | 'sandbox_unavailable' = 'transport_failure',
  ) {
    super(message);
  }
}
export async function cancelSandboxInvocation(
  invoker: RunnerInvoker,
  invocation: string,
): Promise<void> {
  try {
    const result = await invoker.execRunner(
      'cancel',
      Buffer.from(JSON.stringify({ invocation })),
      {
        timeoutMs: 30_000,
        maxBuffer: 1024 * 1024,
      },
    );
    const packet: unknown = JSON.parse(result.stdout);
    if (
      !packet ||
      typeof packet !== 'object' ||
      !('cancelled' in packet) ||
      packet.cancelled !== true
    )
      throw new Error('cancel not confirmed');
  } catch (error) {
    if (
      error instanceof SandboxTransportError &&
      error.reason === 'sandbox_unavailable'
    )
      throw error;
    throw new SandboxTransportError('ACP cancellation not confirmed');
  }
}

/** Called outside the analysis deadline, before sandbox deletion, on success and failure. */
export async function collectSandboxDiagnostics(invoker: RunnerInvoker) {
  const trace = currentBugRcaTrace();
  if (!trace)
    return {
      supported: true,
      complete: false,
      transferred: false,
      invocations: 0,
      bytes: 0,
    };
  const deadline = Date.now() + 120_000;
  const listing = await invoker.execRunner(
    'list-diagnostics',
    Buffer.from('{}'),
    {
      timeoutMs: 5000,
      maxBuffer: 1024 * 1024,
    },
  );
  const items: unknown = JSON.parse(listing.stdout);
  if (!Array.isArray(items) || items.length > 1000)
    throw new Error('Invalid diagnostic listing');
  let bytes = 0,
    complete = true,
    transferred = true,
    invocations = 0;
  for (const item of items as { id: string; finished: boolean }[]) {
    if (
      !item ||
      !/^[a-f0-9-]{36}$/.test(item.id) ||
      typeof item.finished !== 'boolean'
    )
      throw new Error('Invalid diagnostic invocation');
    if (Date.now() >= deadline) {
      complete = false;
      transferred = false;
      break;
    }
    if (!item.finished) {
      try {
        await cancelSandboxInvocation(invoker, item.id);
      } catch {
        complete = false;
        transferred = false;
      }
    }
    let cursor = trace.diagnosticCursor(item.id);
    bytes += cursor;
    for (;;) {
      if (
        Date.now() >= deadline ||
        cursor > maxInvocationBytes ||
        bytes > maxTraceBytes
      ) {
        complete = false;
        transferred = false;
        break;
      }
      const response = await invoker.execRunner(
        'diagnostics',
        Buffer.from(JSON.stringify({ invocation: item.id, cursor })),
        {
          timeoutMs: Math.max(1, Math.min(20_000, deadline - Date.now())),
          maxBuffer: 6 * 1024 * 1024,
        },
      );
      const packet = JSON.parse(response.stdout) as {
        captureStatus?: {
          complete?: boolean;
          truncated?: boolean;
          failed?: boolean;
        };
        available?: boolean;
        cursor?: number;
        next?: number;
        data?: string;
        eof?: boolean;
      };
      if (packet.available === false) {
        complete = false;
        transferred = false;
        break;
      }
      if (
        packet.available !== true ||
        packet.cursor !== cursor ||
        !Number.isSafeInteger(packet.next) ||
        packet.next! < cursor ||
        packet.next! > 65 * 1024 * 1024 ||
        typeof packet.data !== 'string' ||
        typeof packet.eof !== 'boolean'
      )
        throw new Error('Invalid diagnostic packet');
      const data = Buffer.from(packet.data, 'base64');
      if (
        data.toString('base64') !== packet.data ||
        data.length !== packet.next! - cursor ||
        data.length > 4194304 ||
        (!packet.eof && !data.length)
      )
        throw new Error('Invalid diagnostic byte count');
      if (
        cursor + data.length > maxInvocationBytes ||
        bytes + data.length > maxTraceBytes
      ) {
        complete = false;
        transferred = false;
        break;
      }
      trace.diagnostic(item.id, data);
      bytes += data.length;
      cursor = packet.next!;
      if (packet.eof) {
        if (
          packet.captureStatus?.complete !== true ||
          packet.captureStatus.truncated !== false ||
          packet.captureStatus.failed !== false
        )
          complete = false;
        invocations++;
        break;
      }
    }
  }
  trace.event('diagnostics.collected', {
    bytes,
    complete,
    transferred,
    invocations,
  });
  return { supported: true, complete, transferred, invocations, bytes };
}
export interface SandboxTransportRequest {
  mode: 'acpx-sessions' | 'acpx-screenshot';
  role?: string;
  invocation: string;
  input: string;
  deadline: number;
  transportIdleMs: number;
  recoveryTimeoutMs: number;
  signal: AbortSignal;
  pollMs?: number;
}
export type SandboxTransportState =
  'connected' | 'idle' | 'recovering' | 'recovered';
type Packet = {
  state: 'running' | 'finished';
  cursor: number;
  next: number;
  data: string;
  eof: boolean;
  code: number | null;
  diagnostic?: {
    cursor?: number;
    next?: number;
    data?: string;
    failed?: boolean;
  };
};

/** One remote launch; recovery only reads the original invocation's byte cursor. */
export async function streamSandboxInvocation(
  invoker: RunnerInvoker,
  request: SandboxTransportRequest,
  onData: (data: Buffer) => Promise<void>,
  onState: (state: SandboxTransportState, cursor: number) => void,
): Promise<number> {
  let cursor = 0;
  let recoveryStarted: number | undefined;
  let lastData = Date.now();
  let lastIdle = lastData;
  let idle = false;
  const diagnosticCursor = () => {
    try {
      return currentBugRcaTrace()?.diagnosticCursor(request.invocation);
    } catch {
      currentBugRcaTrace()?.event('diagnostics.incremental_warning', {
        complete: false,
      });
      return undefined;
    }
  };
  const check = () => {
    if (request.signal.aborted || Date.now() >= request.deadline)
      throw new SandboxTransportError('transport interrupted');
    if (
      recoveryStarted !== undefined &&
      Date.now() - recoveryStarted >= request.recoveryTimeoutMs
    )
      throw new SandboxTransportError('transport recovery budget exhausted');
  };
  const execute = async (operation: 'start' | 'read', payload: object) => {
    const started = Date.now();
    const timeoutMs = Math.max(
      1,
      Math.min(
        5000,
        request.deadline - started,
        recoveryStarted === undefined
          ? 5000
          : request.recoveryTimeoutMs - (started - recoveryStarted),
      ),
    );
    try {
      return await invoker.execRunner(
        operation,
        Buffer.from(
          JSON.stringify({ invocation: request.invocation, ...payload }),
        ),
        { timeoutMs, maxBuffer: 1024 * 1024 },
      );
    } catch (error) {
      const sshError = error instanceof SshRemoteError ? error : undefined;
      currentBugRcaTrace()?.event('cli.transport_attempt_failed', {
        invocationRef: traceReference(request.invocation),
        operation,
        cursor,
        kind: sshError?.kind ?? 'unknown',
        exitCode: sshError?.exitCode ?? null,
        durationMs: Math.max(0, Date.now() - started),
        timeoutMs,
      });
      throw error;
    }
  };
  const lost = () => {
    recoveryStarted ??= Date.now();
    onState('recovering', cursor);
    if (Date.now() - recoveryStarted >= request.recoveryTimeoutMs)
      throw new SandboxTransportError('transport recovery budget exhausted');
  };
  check();
  // A failed acknowledgement has an unknown outcome. Never re-send start/input.
  try {
    const response = await execute('start', {
      input: request.input,
      role: request.role,
      mode: request.mode,
    });
    const packet: unknown = JSON.parse(response.stdout);
    if (
      !packet ||
      typeof packet !== 'object' ||
      !('accepted' in packet) ||
      packet.accepted !== true
    )
      throw new SandboxTransportError('invalid start acknowledgement');
    onState('connected', cursor);
  } catch (error) {
    if (
      error instanceof SandboxTransportError &&
      error.reason === 'sandbox_unavailable'
    )
      throw error;
    if (error instanceof SandboxTransportError || error instanceof SyntaxError)
      throw new SandboxTransportError('invalid start acknowledgement');
    lost();
  }
  for (;;) {
    check();
    let stdout: string;
    try {
      stdout = (
        await execute('read', {
          cursor,
          diagnosticCursor: diagnosticCursor(),
        })
      ).stdout;
    } catch (error) {
      if (
        error instanceof SandboxTransportError &&
        error.reason === 'sandbox_unavailable'
      )
        throw error;
      lost();
      await delay(
        Math.min(
          request.pollMs ?? 1500,
          Math.max(1, request.deadline - Date.now()),
          Math.max(
            1,
            request.recoveryTimeoutMs - (Date.now() - recoveryStarted!),
          ),
        ),
      );
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(stdout);
    } catch {
      throw new SandboxTransportError('malformed spool response');
    }
    const packet = value as Partial<Packet> | null;
    if (
      !packet ||
      typeof packet !== 'object' ||
      !['running', 'finished'].includes(String(packet.state)) ||
      packet.cursor !== cursor ||
      !Number.isSafeInteger(packet.next) ||
      packet.next! < cursor ||
      packet.next! > 100 * 1024 * 1024 ||
      typeof packet.data !== 'string' ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(packet.data) ||
      typeof packet.eof !== 'boolean' ||
      (packet.state === 'finished' &&
        (!Number.isInteger(packet.code) ||
          packet.code! < 0 ||
          packet.code! > 255))
    )
      throw new SandboxTransportError(
        'remote invocation missing, lost or invalid cursor',
      );
    const data = Buffer.from(packet.data, 'base64');
    if (
      data.length !== packet.next! - cursor ||
      data.toString('base64') !== packet.data ||
      (packet.state === 'running' && packet.code !== null)
    )
      throw new SandboxTransportError('spool byte count mismatch');
    const trace = currentBugRcaTrace();
    if (trace && packet.diagnostic) {
      try {
        const diagnostic = packet.diagnostic;
        const expected = trace.diagnosticCursor(request.invocation);
        if (
          diagnostic.failed ||
          diagnostic.cursor !== expected ||
          !Number.isSafeInteger(diagnostic.next) ||
          diagnostic.next! < expected ||
          diagnostic.next! > 65 * 1024 * 1024 ||
          typeof diagnostic.data !== 'string'
        )
          trace.event('diagnostics.incremental_warning', { complete: false });
        else {
          const bytes = Buffer.from(diagnostic.data, 'base64');
          if (
            bytes.length <= 262144 &&
            bytes.length === diagnostic.next! - expected &&
            bytes.toString('base64') === diagnostic.data
          ) {
            if (bytes.length) trace.diagnostic(request.invocation, bytes);
          } else
            trace.event('diagnostics.incremental_warning', { complete: false });
        }
      } catch {
        trace.event('diagnostics.incremental_warning', { complete: false });
      }
    }
    if (recoveryStarted !== undefined) {
      onState('recovered', cursor);
      recoveryStarted = undefined;
    }
    if (data.length) {
      await onData(data);
      cursor = packet.next!;
      lastData = Date.now();
      if (idle) onState('connected', cursor);
      idle = false;
    }
    if (packet.state === 'finished' && packet.eof) {
      if (idle) onState('connected', cursor);
      return packet.code!;
    }
    if (
      !data.length &&
      Date.now() - lastData >= request.transportIdleMs &&
      Date.now() - lastIdle >= request.transportIdleMs
    ) {
      onState('idle', cursor);
      lastIdle = Date.now();
      idle = true;
    }
    check();
    await delay(
      Math.min(
        request.pollMs ?? 1500,
        Math.max(1, request.deadline - Date.now()),
      ),
    );
  }
}
