import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import {
  analysisIdPattern,
  archiveInvocationFile,
  archiveTraceDirectory,
} from '../archive/paths';
import { exportBugRcaToPhoenix, type BugRcaPhoenixOptions } from './phoenix';

type Fields = Record<string, string | number | boolean | null>;
type Context = { trace: BugRcaTrace; spanId: string };
const context = new AsyncLocalStorage<Context>();
const id = () => randomBytes(8).toString('hex');
export const traceReference = (value: string | undefined): string =>
  createHash('sha256')
    .update(String(value ?? ''))
    .digest('hex')
    .slice(0, 16);

/** Small metadata events; redacted model contents are kept in separate private files. */
export class BugRcaTrace {
  readonly traceId = randomBytes(16).toString('hex');
  readonly rootSpanId = id();
  private stageId = this.rootSpanId;
  private stageName = 'starting';
  private stageStarted = Date.now();
  private sequence = 0;
  private failedWriter = false;
  private closed = false;
  private terminal = false;
  readonly directory: string;
  private readonly started = Date.now();
  private readonly sessions = new Map<string, string>();

  constructor(
    readonly analysisId: string,
    root: string,
    private readonly phoenix: BugRcaPhoenixOptions = {},
    readonly replayRunsDirectory?: string,
  ) {
    // Run identifiers must never become a filesystem path unchecked.
    const folder = analysisIdPattern.test(analysisId)
      ? analysisId
      : traceReference(analysisId);
    this.directory = path.join(
      root,
      archiveTraceDirectory,
      folder,
      this.traceId,
    );
  }

  private persist(action: () => void): void {
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      action();
    } catch {
      if (!this.failedWriter) {
        this.failedWriter = true;
        console.warn(
          `Failed to write RCA trace traceId=${this.traceId}: check LOG_DIR permissions and disk space`,
        );
      }
    }
  }

  diagnostic(invocation: string, data: Buffer): void {
    if (!analysisIdPattern.test(invocation))
      throw new Error('Invalid diagnostic invocation ID');
    this.persist(() =>
      appendFileSync(
        path.join(this.directory, archiveInvocationFile(invocation)),
        data,
        { mode: 0o600 },
      ),
    );
    if (this.failedWriter) throw new Error('Diagnostic persistence failed');
  }

  diagnosticCursor(invocation: string): number {
    if (!analysisIdPattern.test(invocation))
      throw new Error('Invalid diagnostic invocation ID');
    try {
      return statSync(
        path.join(this.directory, archiveInvocationFile(invocation)),
      ).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  }

  event(event: string, fields: Fields = {}, spanId?: string): void {
    if (this.closed || this.sequence >= 20000) return;
    const parent = context.getStore();
    const row = {
      ...fields,
      timestamp: new Date().toISOString(),
      elapsedMs: Date.now() - this.started,
      sequence: ++this.sequence,
      traceId: this.traceId,
      analysisId: this.analysisId,
      spanId: spanId ?? (parent?.trace === this ? parent.spanId : this.stageId),
      event,
    };
    this.persist(() =>
      appendFileSync(
        path.join(this.directory, 'trace.jsonl'),
        JSON.stringify(row) + '\n',
        { mode: 0o600 },
      ),
    );
  }

  snapshot(outcome: string): void {
    if (this.closed || (this.terminal && outcome === 'running')) return;
    if (outcome !== 'running') this.terminal = true;
    this.persist(() => {
      const file = path.join(this.directory, 'snapshot.json');
      writeFileSync(
        file + '.tmp',
        JSON.stringify(
          {
            traceId: this.traceId,
            analysisId: this.analysisId,
            outcome,
            stage: this.stageName,
            elapsedMs: Date.now() - this.started,
            stageElapsedMs: Date.now() - this.stageStarted,
            sessions: [...this.sessions.values()].map(
              (value) => JSON.parse(value) as unknown,
            ),
            eventsTruncated: this.sequence >= 20000,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      renameSync(file + '.tmp', file);
    });
  }

  stage(name: string): void {
    this.event(
      'stage.end',
      { name: this.stageName, durationMs: Date.now() - this.stageStarted },
      this.stageId,
    );
    this.stageName = name;
    this.stageStarted = Date.now();
    this.stageId = id();
    this.event(
      'stage.start',
      { name, parentSpanId: this.rootSpanId },
      this.stageId,
    );
    this.snapshot('running');
  }

  progress(session: string, summary: Fields, heartbeat = false): void {
    if (this.closed || this.terminal) return;
    const key = traceReference(session);
    // Remaining budget changes every poll; it must not defeat state deduplication.
    const { remainingMs: _remainingMs, ...state } = summary;
    void _remainingMs;
    const encoded = JSON.stringify({ session: key, ...state });
    if (this.sessions.get(key) !== encoded || heartbeat) {
      this.sessions.set(key, encoded);
      this.event('model.progress', { session: key, ...summary, heartbeat });
      this.snapshot('running');
    }
  }

  async span<T>(name: string, work: () => Promise<T>): Promise<T> {
    const spanId = id();
    const parent = context.getStore();
    const parentSpanId =
      parent?.trace === this && parent.spanId !== this.rootSpanId
        ? parent.spanId
        : this.stageId;
    this.event('span.start', { name, parentSpanId }, spanId);
    const started = Date.now();
    try {
      const value = await context.run({ trace: this, spanId }, work);
      this.event(
        'span.end',
        { name, durationMs: Date.now() - started, outcome: 'success' },
        spanId,
      );
      return value;
    } catch (error) {
      this.event(
        'span.end',
        { name, durationMs: Date.now() - started, outcome: 'error' },
        spanId,
      );
      throw error;
    }
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    console.log(
      `RCA trace started analysisId=${this.analysisId} traceId=${this.traceId} directory=${this.directory}`,
    );
    this.event('trace.start', {}, this.rootSpanId);
    try {
      const value = await context.run(
        { trace: this, spanId: this.rootSpanId },
        work,
      );
      if (!this.terminal) this.snapshot('success');
      return value;
    } catch (error) {
      this.event('trace.error', {}, this.rootSpanId);
      this.snapshot('error');
      throw error;
    } finally {
      this.event(
        'stage.end',
        { name: this.stageName, durationMs: Date.now() - this.stageStarted },
        this.stageId,
      );
      this.event(
        'trace.end',
        { durationMs: Date.now() - this.started },
        this.rootSpanId,
      );
      this.closed = true;
      if (this.phoenix.endpoint) {
        let status: unknown;
        try {
          status = await exportBugRcaToPhoenix(
            this.directory,
            this,
            this.phoenix,
          );
        } catch {
          status = {
            status: 'failed',
            traceId: this.traceId,
            replayFile: 'phoenix-export.json',
          };
          console.warn(
            `Phoenix export failed traceId=${this.traceId}: check Collector URL, authentication, and connectivity; replay local phoenix-export.json after fixing`,
          );
        }
        this.persist(() =>
          writeFileSync(
            path.join(this.directory, 'phoenix-status.json'),
            JSON.stringify(status),
            { mode: 0o600 },
          ),
        );
      }
      console.log(
        `RCA trace finished analysisId=${this.analysisId} traceId=${this.traceId} directory=${this.directory}`,
      );
    }
  }
}

export const currentBugRcaTrace = (): BugRcaTrace | undefined =>
  context.getStore()?.trace;
export const bugRcaTraceparent = (): string | undefined => {
  const active = context.getStore();
  return active ? `00-${active.trace.traceId}-${active.spanId}-01` : undefined;
};
export function bugRcaSpan<T>(
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  return currentBugRcaTrace()?.span(name, work) ?? work();
}
