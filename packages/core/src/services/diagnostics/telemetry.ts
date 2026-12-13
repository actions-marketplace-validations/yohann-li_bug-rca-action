import { createHmac, randomBytes } from 'node:crypto';
import { BugRcaTrace, traceReference } from './trace';

type Fields = Record<string, string | number | boolean | null>;
const fingerprintKey = randomBytes(32);
const identifier = (value: unknown): string =>
  typeof value === 'string' &&
  /^[a-z0-9][a-z0-9_.:/-]{0,79}$/i.test(value) &&
  !/bearer|secret|password|eyJ/i.test(value)
    ? value
    : 'unknown';
const number = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;
const string = (value: unknown): string =>
  typeof value === 'string' ? value : '';
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** Per-process keyed fingerprints allow equality checks without exposing dictionary hashes. */
export function telemetryFingerprint(value: unknown): string {
  let serialized: string;
  try {
    serialized =
      JSON.stringify(value, (_key, item: unknown) =>
        item !== null && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(
              Object.entries(item).sort(([a], [b]) => a.localeCompare(b)),
            )
          : item,
      ) ?? 'null';
  } catch {
    serialized = 'unserializable';
  }
  return createHmac('sha256', fingerprintKey)
    .update(serialized)
    .digest('hex')
    .slice(0, 24);
}

function sourcePath(value: unknown): string {
  const p = string(value)
    .replaceAll('\\', '/')
    .replace(/^\/workspace\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\//, '');
  if (
    !/^(apps|packages|src|test|tests)\/[A-Za-z0-9_./-]+$/.test(p) ||
    /(^|\/)\.\.(\/|$)|\.env|secret|credential|private|\.pem|\.key/i.test(p)
  )
    return 'withheld';
  return p.slice(0, 200);
}

function requestPath(value: unknown): string {
  try {
    const p = new URL(string(value), 'http://placeholder').pathname;
    if (!/^\/[A-Za-z0-9_/:.@-]*$/.test(p)) return 'withheld';
    if (!/^\/api\//.test(p)) return 'withheld';
    return p
      .replace(/[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+/g, ':value')
      .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi, ':id')
      .replace(/\d{5,}/g, ':id')
      .slice(0, 180);
  } catch {
    return 'withheld';
  }
}

/** Deliberately NOT a regex-based redaction of arbitrary command/script text. */
export function summarizeToolInput(tool: string, value: unknown): Fields {
  const input = record(value);
  const summary: Fields = { inputFingerprint: telemetryFingerprint(input) };
  if (tool === 'bash') {
    const command = string(input.command);
    const executables = [
      ...command.matchAll(
        /(?:^|[;&|\n])\s*(?:\([^)]*\)\s*)?([A-Za-z][A-Za-z0-9_-]*)\b/g,
      ),
    ]
      .map((match) => match[1])
      .filter((name) =>
        [
          'git',
          'node',
          'npm',
          'pnpm',
          'npx',
          'ls',
          'pwd',
          'cat',
          'head',
          'tail',
          'sed',
          'rg',
          'grep',
          'find',
          'wc',
          'python',
          'python3',
          'curl',
          'echo',
        ].includes(name),
      );
    summary.executables =
      [...new Set(executables)].slice(0, 8).join(',') || 'other';
    summary.commandChars = command.length;
    summary.gitActions = [
      ...command.matchAll(
        /\bgit\s+(show|log|diff|blame|merge-base|status|rev-parse)\b/g,
      ),
    ]
      .map((match) => match[1])
      .slice(0, 8)
      .join(',');
    summary.packageAction =
      /\b(?:npm|pnpm)\s+(?:run\s+)?(test|build|lint|typecheck|verify)\b/.exec(
        command,
      )?.[1] ?? 'other';
    summary.commandKind = /\b(jest|vitest|test(?::[a-z-]+)?)\b/.test(command)
      ? 'test'
      : /\bgit\s+(show|log|diff|blame|merge-base)\b/.test(command)
        ? 'git-inspection'
        : /\b(rg|grep|find|cat|sed|head|tail)\b/.test(command)
          ? 'code-inspection'
          : 'other';
  } else if (['read', 'write', 'edit', 'glob', 'grep'].includes(tool)) {
    summary.sourcePath = sourcePath(input.filePath ?? input.path);
    summary.patternFingerprint = telemetryFingerprint(input.pattern ?? null);
  } else if (tool.startsWith('playwright_')) {
    if (tool === 'playwright_browser_navigate')
      summary.requestPath = requestPath(input.url);
    summary.scriptChars = string(input.function ?? input.code).length;
    summary.scriptFingerprint = telemetryFingerprint(
      input.function ?? input.code ?? null,
    );
  }
  return summary;
}

export type BugRcaMessage = {
  info: {
    id?: string;
    role: string;
    parentID?: string;
    agent?: string;
    mode?: string;
    modelID?: string;
    providerID?: string;
    time?: { created?: number; completed?: number };
    tokens?: {
      input?: number;
      output?: number;
      reasoning?: number;
      cache?: { read?: number; write?: number };
    };
    finish?: string;
    error?: { message?: string; name?: string };
  };
  parts: Array<{
    type: string;
    text?: string;
    id?: string;
    callID?: string;
    tool?: string;
    state?: {
      status?: string;
      input?: unknown;
      time?: { start?: number; end?: number };
      output?: string;
      error?: string;
    };
  }>;
};

/** One observer per prompt; child sessions use the same trace and their actual parent. */
export class BugRcaTelemetry {
  private readonly seen = new Map<string, string>();
  private readonly tools = new Map<string, Map<string, string>>();
  constructor(readonly trace: BugRcaTrace) {}

  observe(
    sessionId: string,
    parentId: string | null,
    rows: BugRcaMessage[],
    statusValue: unknown,
    heartbeat: boolean,
  ): void {
    const session = traceReference(sessionId);
    const parentSession = parentId ? traceReference(parentId) : null;
    if (!this.seen.has(`session:${session}`)) {
      this.seen.set(`session:${session}`, 'seen');
      this.trace.event('session.observed', { session, parentSession });
    }
    const toolStates = this.tools.get(session) ?? new Map<string, string>();
    this.tools.set(session, toolStates);
    let lastTool = 'none',
      lastToolState = 'none';
    for (const row of rows) {
      if (row.info.role !== 'assistant') continue;
      const message = traceReference(row.info.id);
      const startedAt = number(row.info.time?.created),
        completedAt = number(row.info.time?.completed);
      const finish = [
        'stop',
        'tool-calls',
        'length',
        'content-filter',
      ].includes(row.info.finish ?? '')
        ? row.info.finish!
        : 'unknown';
      const round: Fields = {
        session,
        parentSession,
        message,
        startedAt,
        completedAt,
        durationMs:
          completedAt && startedAt ? Math.max(0, completedAt - startedAt) : 0,
        finish,
        hasError: Boolean(row.info.error),
        inputTokens: number(row.info.tokens?.input),
        outputTokens: number(row.info.tokens?.output),
        reasoningTokens: number(row.info.tokens?.reasoning),
        cacheReadTokens: number(row.info.tokens?.cache?.read),
        cacheWriteTokens: number(row.info.tokens?.cache?.write),
        textChars: row.parts
          .filter((p) => p.type === 'text')
          .reduce((sum, p) => sum + string(p.text).length, 0),
        reasoningChars: row.parts
          .filter((p) => p.type === 'reasoning')
          .reduce((sum, p) => sum + string(p.text).length, 0),
        model: identifier(row.info.modelID),
        provider: identifier(row.info.providerID),
        agent: ['explore', 'general', 'build', 'plan'].includes(
          row.info.agent ?? row.info.mode ?? '',
        )
          ? (row.info.agent ?? row.info.mode)!
          : 'other',
        errorKind: [
          'APIError',
          'ContextOverflowError',
          'MessageAbortedError',
          'OutputLengthError',
          'MessageOutputLengthError',
          'ProviderAuthError',
        ].includes(row.info.error?.name ?? '')
          ? row.info.error!.name!
          : row.info.error
            ? 'other'
            : 'none',
      };
      const roundKey = `round:${session}:${message}`;
      const encoded = JSON.stringify(round);
      if (this.seen.get(roundKey) !== encoded) {
        this.seen.set(roundKey, encoded);
        this.trace.event('model.round', round);
      }
      for (const part of row.parts.filter((p) => p.type === 'tool')) {
        const call = traceReference(
          `${sessionId}/${row.info.id}/${part.callID ?? part.id}`,
        );
        const state = ['pending', 'running', 'completed', 'error'].includes(
          part.state?.status ?? '',
        )
          ? part.state!.status!
          : 'unknown';
        const tool =
          /^(?:bash|read|write|edit|glob|grep|task|webfetch|websearch|apply_patch|playwright_[a-z_]+)$/.test(
            part.tool ?? '',
          )
            ? part.tool!
            : 'other';
        lastTool = tool;
        lastToolState = state;
        if (toolStates.get(call) === state) continue;
        toolStates.set(call, state);
        const error = string(part.state?.error);
        const errorKind = !error
          ? 'none'
          : /timeout|timed out/i.test(error)
            ? 'timeout'
            : /not found|ENOENT|does not exist/i.test(error)
              ? 'not-found'
              : /permission|forbidden|403/i.test(error)
                ? 'permission'
                : /unauthorized|401/i.test(error)
                  ? 'authentication'
                  : 'other';
        this.trace.event('tool.state', {
          session,
          parentSession,
          message,
          call,
          tool,
          state,
          startedAt: number(part.state?.time?.start),
          completedAt: number(part.state?.time?.end),
          durationMs:
            part.state?.time?.end && part.state.time.start
              ? Math.max(0, part.state.time.end - part.state.time.start)
              : 0,
          outputChars: string(part.state?.output).length,
          outputFingerprint: telemetryFingerprint(part.state?.output ?? null),
          hasError: Boolean(error),
          errorKind,
          ...summarizeToolInput(tool, part.state?.input),
        });
      }
    }
    const latest = rows.filter((row) => row.info.role === 'assistant').at(-1);
    const status = record(statusValue);
    this.trace.progress(
      sessionId,
      {
        parentSession,
        messages: rows.length,
        latestMessage: traceReference(latest?.info.id),
        completed: Boolean(latest?.info.time?.completed),
        finish: ['stop', 'tool-calls', 'length', 'content-filter'].includes(
          latest?.info.finish ?? '',
        )
          ? latest!.info.finish!
          : 'unknown',
        textChars:
          latest?.parts
            .filter((p) => p.type === 'text')
            .reduce((sum, p) => sum + string(p.text).length, 0) ?? 0,
        toolCalls: toolStates.size,
        pendingTools: [...toolStates.values()].filter(
          (s) => s === 'pending' || s === 'running',
        ).length,
        lastTool,
        lastToolState,
        sessionStatus: ['busy', 'idle', 'retry'].includes(string(status.type))
          ? string(status.type)
          : 'absent',
        retryAttempt: number(status.attempt),
      },
      heartbeat,
    );
  }
}
