import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

type Row = Record<string, unknown>;
export interface BugRcaPhoenixOptions {
  endpoint?: string;
  project?: string;
  apiKey?: string;
}
export interface BugRcaPhoenixSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: {
    key: string;
    value:
      | { stringValue: string }
      | { intValue: string }
      | { doubleValue: number }
      | { boolValue: boolean };
  }[];
  status: { code: number };
}
const identifier = (value: string) =>
  createHash('sha256').update(value).digest('hex').slice(0, 16);
const time = (value: unknown, fallback: number) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? Date.parse(value)
    : fallback;
const json = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value ?? null);
const object = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : {};
function responseMessage(value: unknown): Row {
  if (typeof value !== 'string') return object(value);
  const message: Row = {};
  for (const line of value.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      const event = object(JSON.parse(line.slice(6)));
      if (event.type === 'message_start')
        Object.assign(message, object(event.message));
      if (event.usage)
        message.usage = { ...object(message.usage), ...object(event.usage) };
    } catch {
      /* SSE comments and [DONE] are not model response objects. */
    }
  }
  return message;
}

/** Reconstruct only observed relations; never infer that a tool call proves reproduction. */
export function buildBugRcaPhoenixSpans(input: {
  traceId: string;
  rootSpanId: string;
  analysisId: string;
  events: Row[];
  diagnostics: { invocation: string; rows: Row[] }[];
}): BugRcaPhoenixSpan[] {
  const first = time(input.events[0]?.timestamp, Date.now());
  const last = time(input.events.at(-1)?.timestamp, first);
  const result = input.events.find((row) => row.event === 'analysis.result');
  const spans = new Map<string, BugRcaPhoenixSpan>();
  const add = (
    spanId: string,
    parentSpanId: string | undefined,
    name: string,
    start: number,
    end: number,
    kind: string,
    attrs: Row = {},
    error = false,
  ) => {
    const span: BugRcaPhoenixSpan = {
      traceId: input.traceId,
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name,
      kind: 1,
      startTimeUnixNano: String(BigInt(Math.trunc(start)) * 1_000_000n),
      endTimeUnixNano: String(
        BigInt(Math.trunc(Math.max(start, end))) * 1_000_000n,
      ),
      attributes: Object.entries({
        'openinference.span.kind': kind,
        'session.id': input.analysisId,
        'rca.analysis_id': input.analysisId,
        ...attrs,
      })
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => ({
          key,
          value:
            typeof value === 'boolean'
              ? { boolValue: value }
              : typeof value === 'number'
                ? Number.isSafeInteger(value)
                  ? { intValue: String(value) }
                  : { doubleValue: value }
                : { stringValue: json(value) },
        })),
      status: { code: error ? 2 : 1 },
    };
    spans.set(spanId, span);
    return span;
  };
  add(
    input.rootSpanId,
    undefined,
    'rca.analysis',
    first,
    last,
    'CHAIN',
    {
      ...input.events.find((row) => row.event === 'analysis.context'),
      'rca.status': result?.status ?? 'unknown',
      'rca.stop_reason': result?.stopReason ?? 'none',
      'output.value': result
        ? json(result)
        : 'No final analysis state recorded',
    },
    result?.status === 'failed' ||
      input.events.some((row) => row.event === 'trace.error'),
  );
  for (const row of input.events) {
    if (
      !['stage.start', 'span.start'].includes(String(row.event)) ||
      typeof row.spanId !== 'string'
    )
      continue;
    const ending = input.events.find(
      (end) =>
        end.spanId === row.spanId &&
        end.event === String(row.event).replace('start', 'end'),
    );
    add(
      row.spanId,
      typeof row.parentSpanId === 'string'
        ? row.parentSpanId
        : input.rootSpanId,
      String(row.name),
      time(row.timestamp, first),
      time(ending?.timestamp, last),
      'CHAIN',
      {},
      ending?.outcome === 'error' || !ending,
    );
  }
  for (const { invocation, rows } of input.diagnostics) {
    const context = rows.find((row) => row.event === 'cli.invocation');
    const role = typeof context?.role === 'string' ? context.role : 'unknown';
    const submitted = input.events.find(
      (row) => row.event === 'model.submit' && row.invocation === invocation,
    );
    const invocationId = identifier('invocation/' + invocation);
    const started = time(rows[0]?.timestamp, first),
      ended = time(rows.at(-1)?.timestamp, last);
    const metadata = {
      'rca.invocation': invocation,
      'rca.role': role,
      'rca.agent_session_id': context?.sessionId ?? 'unknown',
    };
    const toolSpanId = (id: unknown) =>
      identifier(`tool/${invocation}/${String(id)}`);
    const cliMessages = rows
      .filter((row) => row.event === 'cli.event')
      .map<Row>((row) => ({ ...object(row.data), timestamp: row.timestamp }));
    const parentTools = new Map<string, string>();
    for (const row of cliMessages) {
      const message = object(row.message);
      if (
        typeof message.id === 'string' &&
        typeof row.parent_tool_use_id === 'string'
      )
        parentTools.set(message.id, toolSpanId(row.parent_tool_use_id));
    }
    add(
      invocationId,
      typeof submitted?.spanId === 'string' && spans.has(submitted.spanId)
        ? submitted.spanId
        : input.rootSpanId,
      `agent.${role}`,
      started,
      ended,
      'AGENT',
      {
        ...metadata,
        'input.value': rows.find((row) => row.event === 'cli.input')?.input,
        'output.value': cliMessages.find((row) => row.type === 'result'),
      },
      !cliMessages.some(
        (row) =>
          row.type === 'result' &&
          row.is_error !== true &&
          row.subtype === 'success',
      ),
    );
    const modelParents = new Map<string, string>();
    for (const request of rows.filter((row) => row.event === 'http.request')) {
      const bodies = rows.filter((row) => row.requestId === request.requestId);
      const requestBody = bodies.find(
        (row) => row.event === 'http.request_body',
      );
      const response = bodies.find((row) => row.event === 'http.response_body');
      const headers = bodies.find((row) => row.event === 'http.response');
      const message = responseMessage(response?.body),
        usage = object(message.usage);
      const spanId = identifier(
        `http/${invocation}/${String(request.requestId)}`,
      );
      if (typeof message.id === 'string') modelParents.set(message.id, spanId);
      const error =
        Number(headers?.status ?? 0) >= 400 || response?.complete !== true;
      add(
        spanId,
        parentTools.get(String(message.id)) ?? invocationId,
        'model.request',
        time(request.timestamp, started),
        time(response?.timestamp ?? headers?.timestamp, ended),
        'LLM',
        {
          ...metadata,
          'rca.http_attempt_id': request.requestId,
          'http.request.method': request.method,
          'url.full': request.url,
          'http.response.status_code': headers?.status,
          'http.request.headers': request.headers,
          'http.response.headers': headers?.headers,
          'rca.response_complete': response?.complete === true,
          'rca.body_truncated':
            response?.bodyTruncated === true ||
            requestBody?.bodyTruncated === true,
          'llm.model_name': object(requestBody?.body).model,
          'llm.token_count.prompt': usage.input_tokens,
          'llm.token_count.completion': usage.output_tokens,
          'rca.cache_read_tokens': usage.cache_read_input_tokens,
          'rca.cache_write_tokens': usage.cache_creation_input_tokens,
          'input.value': requestBody?.body,
          'input.mime_type': 'application/json',
          'output.value': response?.body ?? '[response unavailable]',
          'output.mime_type':
            typeof response?.body === 'string'
              ? 'text/plain'
              : 'application/json',
          'error.message': error
            ? json(
                object(object(response?.body).error).message ??
                  'HTTP request failed or was interrupted',
              )
            : undefined,
        },
        error,
      );
    }
    for (const row of cliMessages.filter((row) => row.type === 'assistant')) {
      const message = object(row.message);
      for (const part of Array.isArray(message.content)
        ? message.content.map(object)
        : []) {
        if (part.type !== 'tool_use' || typeof part.id !== 'string') continue;
        let returned: Row | undefined, completed: unknown;
        for (const candidate of cliMessages.filter(
          (value) => value.type === 'user',
        )) {
          const parts = object(candidate.message).content;
          returned = (Array.isArray(parts) ? parts.map(object) : []).find(
            (value) =>
              value.type === 'tool_result' && value.tool_use_id === part.id,
          );
          if (returned) {
            completed = candidate.timestamp;
            break;
          }
        }
        add(
          toolSpanId(part.id),
          modelParents.get(String(message.id)) ??
            (typeof row.parent_tool_use_id === 'string'
              ? toolSpanId(row.parent_tool_use_id)
              : invocationId),
          String(part.name),
          time(row.timestamp, started),
          time(completed, ended),
          ['Agent', 'Task'].includes(String(part.name)) ? 'AGENT' : 'TOOL',
          {
            ...metadata,
            'tool.name': part.name,
            'tool.parameters': part.input,
            'input.value': part.input,
            'input.mime_type': 'application/json',
            'output.value': returned?.content ?? '[tool result unavailable]',
            'rca.tool_call_id': part.id,
            'rca.tool_completed': Boolean(returned),
          },
          !returned || returned.is_error === true,
        );
      }
    }
  }
  // Missing parents remain explicit without producing disconnected trees.
  for (const span of spans.values())
    if (span.parentSpanId && !spans.has(span.parentSpanId))
      span.parentSpanId = input.rootSpanId;
  return [...spans.values()];
}

/** Standard OTLP/JSON goes to a Collector, which exports protobuf to Phoenix. */
export async function exportBugRcaToPhoenix(
  directory: string,
  input: { traceId: string; rootSpanId: string; analysisId: string },
  options: BugRcaPhoenixOptions,
) {
  if (!options.endpoint) return { status: 'disabled' as const };
  const endpoint = new URL(options.endpoint);
  if (
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('Invalid OTLP endpoint');
  const readRows = (file: string): Row[] =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [object(JSON.parse(line))];
        } catch {
          return [{ event: 'capture.invalid_record' }];
        }
      });
  const spans = buildBugRcaPhoenixSpans({
    ...input,
    events: readRows(path.join(directory, 'trace.jsonl')),
    diagnostics: readdirSync(directory)
      .filter((file) => /^model-[a-f0-9-]{36}\.jsonl$/.test(file))
      .map((file) => ({
        invocation: file.slice(6, -6),
        rows: readRows(path.join(directory, file)),
      })),
  });
  const batches = [];
  for (let start = 0; start < spans.length; start += 50)
    batches.push({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'devops-bug-rca' } },
              {
                key: 'openinference.project.name',
                value: {
                  stringValue: options.project || 'bug-root-cause-analysis',
                },
              },
            ],
          },
          scopeSpans: [
            {
              scope: { name: 'devops.bug-rca', version: '1' },
              spans: spans.slice(start, start + 50),
            },
          ],
        },
      ],
    });
  // Preserve a replayable export even if the Collector is unavailable; never store credentials.
  writeFileSync(
    path.join(directory, 'phoenix-export.json'),
    JSON.stringify({ version: 1, ...input, batches }),
    { mode: 0o600 },
  );
  const deadline = Date.now() + 10_000;
  for (const batch of batches) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Phoenix export deadline exceeded');
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(3000, remaining)),
      headers: {
        'content-type': 'application/json',
        ...(options.apiKey
          ? { authorization: `Bearer ${options.apiKey}` }
          : {}),
      },
      body: JSON.stringify(batch),
    });
    if (!response.ok)
      throw new Error(`Phoenix Collector returned HTTP ${response.status}`);
    const text = await response.text();
    if (text) {
      const acknowledgement = object(JSON.parse(text)),
        partial = object(
          acknowledgement.partialSuccess ?? acknowledgement.partial_success,
        );
      if (
        Number(partial.rejectedSpans ?? partial.rejected_spans ?? 0) > 0 ||
        partial.errorMessage ||
        partial.error_message
      )
        throw new Error('Phoenix Collector partially rejected spans');
    }
  }
  return {
    status: 'exported' as const,
    spans: spans.length,
    batches: batches.length,
  };
}
