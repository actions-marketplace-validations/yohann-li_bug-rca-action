import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { analysisIdPattern } from '../archive/paths';

const flowName = 'bug-rca';
const paths = {
  flow: 'flow.json',
  trace: 'trace.ndjson',
  runProjection: 'projections/run.json',
  liveProjection: 'projections/live.json',
  stepsProjection: 'projections/steps.json',
  sessionsDir: 'sessions',
  artifactsDir: 'artifacts',
};
const id = z.string().regex(/^[^\s\p{Cc}]{1,256}$/u);
const at = z.iso.datetime();
const turnFields = { at, sessionId: id, turnId: z.uuid() };
const eventSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('session'),
    at,
    sessionId: id,
    recordId: id.optional(),
    agentId: id.optional(),
    role: z.literal('entry'),
  }),
  z.object({ kind: z.literal('turn'), ...turnFields }),
  z.object({ kind: z.literal('output'), ...turnFields }),
  z.object({
    kind: z.literal('tool'),
    ...turnFields,
    tool: z.int().positive(),
    title: z.enum([
      'Read',
      'Grep',
      'Glob',
      'Write',
      'Edit',
      'Bash',
      'rca_context',
      'Playwright',
      'Agent',
      'Tool',
    ]),
    status: z.enum(['pending', 'in_progress', 'completed', 'failed']),
    agentIds: z.array(z.guid()).max(256).optional(),
  }),
  z.object({
    kind: z.literal('finish'),
    ...turnFields,
    status: z.enum(['idle', 'failed', 'cancelled']),
  }),
]);

type RunStatus = 'completed' | 'failed' | 'timed_out';
type Outcome = 'ok' | 'failed' | 'cancelled' | 'timed_out';
type Artifact = {
  path: string;
  mediaType: string;
  bytes: number;
  sha256: string;
};
type Binding = {
  key: string;
  handle: string;
  bundleId: string;
  name: string;
  agentName: string;
  agentCommand: string;
  cwd: string;
  acpxRecordId?: string;
  acpSessionId: string;
  agentSessionId?: string;
};
type Session = {
  binding: Binding;
  createdAt: string;
  turns: number;
  messages: object[];
  previous?: Turn;
  events: { seq: number; at: string; direction: string; message: object }[];
};
type ToolUse = {
  id: string;
  name: string;
  raw_input: string;
  input: object;
  is_input_complete: boolean;
  thought_signature: null;
};
type AgentMessage = {
  content: ({ Text: string } | { ToolUse: ToolUse })[];
  tool_results: Record<string, object>;
};
type Turn = {
  nodeId: string;
  attemptId: string;
  turnId: string;
  session: Session;
  startedAt: string;
  finishedAt?: string;
  outcome?: Outcome;
  messageStart: number;
  eventStartSeq: number;
  eventEndSeq?: number;
  messageEnd?: number;
  promptArtifact: Artifact;
  response?: Artifact;
  agentMessage?: AgentMessage;
  tools: Map<number, ToolUse>;
  agentIds: Set<string>;
};

const ndjson = (rows: object[]) =>
  rows.map((row) => JSON.stringify(row) + '\n').join('');
const replyText =
  'Model returned text; full body is stored in private diagnostics.';

/** Projects only new host-observed lifecycle metadata into the acpx replay format. */
export class AcpxReplay {
  private readonly sessions = new Map<string, Session>();
  private readonly turns = new Map<string, Turn>();
  private readonly active = new Map<string, Turn>();
  private readonly edges: { from: string; to: string }[] = [];
  private readonly files = new Map<string, string>();
  private readonly events: object[] = [];
  private readonly runId: string;
  private readonly runTitle: string;
  private readonly startedAt = new Date().toISOString();
  private updates = 0;
  private truncated = false;

  constructor(analysisId: string, invocation: string) {
    if (
      !analysisIdPattern.test(analysisId) ||
      !analysisIdPattern.test(invocation)
    )
      throw new Error('Invalid replay scope');
    this.runId = `${this.startedAt.replace(/[:.]/g, '')}-bug-rca-${analysisId}-${invocation}`;
    this.runTitle = `Bug RCA · ${analysisId}`;
    this.trace(this.startedAt, 'run', 'run_started', { flowName });
  }

  private trace(
    at: string,
    scope: string,
    type: string,
    payload: object,
    turn?: Turn,
  ) {
    this.events.push({
      seq: this.events.length + 1,
      at,
      scope,
      type,
      runId: this.runId,
      payload,
      ...(turn && {
        nodeId: turn.nodeId,
        attemptId: turn.attemptId,
        sessionId: turn.session.binding.bundleId,
      }),
    });
  }

  private artifact(content: string, mediaType = 'text/plain'): Artifact {
    const sha256 = createHash('sha256').update(content).digest('hex');
    const file = `artifacts/sha256-${sha256}.${mediaType === 'application/json' ? 'json' : 'txt'}`;
    this.files.set(file, content);
    return { path: file, mediaType, bytes: Buffer.byteLength(content), sha256 };
  }

  observe(value: unknown) {
    const parsed = eventSchema.safeParse(value);
    if (!parsed.success) {
      this.truncated = true;
      return;
    }
    const event = parsed.data;
    if (event.kind === 'session') {
      if (this.sessions.has(event.sessionId) || this.sessions.size >= 1) return;
      const bundleId = 'entry';
      const binding: Binding = {
        key: bundleId,
        handle: bundleId,
        bundleId,
        name: 'entry',
        agentName: 'rca',
        agentCommand: '',
        cwd: '',
        acpSessionId: event.sessionId,
        ...(event.recordId && { acpxRecordId: event.recordId }),
        ...(event.agentId && { agentSessionId: event.agentId }),
      };
      this.sessions.set(event.sessionId, {
        binding,
        createdAt: event.at,
        turns: 0,
        messages: [],
        events: [],
      });
      this.trace(event.at, 'session', 'session_bound', {
        sessionId: bundleId,
        handle: bundleId,
        bindingArtifact: this.artifact(
          JSON.stringify(binding),
          'application/json',
        ),
      });
      return;
    }
    const session = this.sessions.get(event.sessionId);
    if (!session) return;
    if (event.kind === 'turn') {
      if (this.turns.has(event.turnId) || this.active.has(event.sessionId))
        return;
      if (this.turns.size === 2000) {
        this.truncated = true;
        return;
      }
      const previous = session.previous;
      const prompt = 'Host started investigation.';
      const nodeId = `${session.binding.name} · turn ${++session.turns}`;
      const turn: Turn = {
        nodeId,
        attemptId: `${nodeId}#1`,
        turnId: event.turnId,
        session,
        startedAt: event.at,
        messageStart: session.messages.length,
        eventStartSeq: session.events.length + 1,
        promptArtifact: this.artifact(prompt),
        tools: new Map(),
        agentIds: new Set(),
      };
      session.messages.push({
        User: { id: event.turnId, content: [{ Text: prompt }] },
      });
      session.events.push({
        seq: turn.eventStartSeq,
        at: event.at,
        direction: 'outbound',
        message: {
          jsonrpc: '2.0',
          id: event.turnId,
          method: 'session/prompt',
          params: {
            sessionId: event.sessionId,
            prompt: [{ type: 'text', text: prompt }],
          },
        },
      });
      this.turns.set(event.turnId, turn);
      this.active.set(event.sessionId, turn);
      session.previous = turn;
      if (previous) this.edges.push({ from: previous.nodeId, to: nodeId });
      this.trace(event.at, 'node', 'node_started', { nodeType: 'acp' }, turn);
      this.trace(
        event.at,
        'acp',
        'acp_prompt_prepared',
        { promptArtifact: turn.promptArtifact },
        turn,
      );
      return;
    }
    const turn = this.turns.get(event.turnId);
    if (!turn || turn !== this.active.get(event.sessionId)) return;
    if (event.kind === 'finish') {
      this.finish(
        turn,
        event.at,
        event.status === 'idle' ? 'ok' : event.status,
      );
      return;
    }
    if (event.kind === 'output' && turn.response) return;
    if (this.updates >= 20_000) {
      this.truncated = true;
      return;
    }
    if (!turn.agentMessage) {
      turn.agentMessage = { content: [], tool_results: {} };
      session.messages.push({ Agent: turn.agentMessage });
    }
    const agent = turn.agentMessage;
    let update: object;
    if (event.kind === 'tool') {
      if (event.title === 'Agent') {
        const { acpSessionId, agentSessionId } = session.binding;
        for (const agentId of event.agentIds ?? []) {
          if (turn.agentIds.size >= 256) break;
          if (agentId !== acpSessionId && agentId !== agentSessionId)
            turn.agentIds.add(agentId);
        }
      }
      const toolCallId = `${event.turnId}-${event.tool}`;
      const previous = turn.tools.get(event.tool);
      const tool = previous ?? {
        id: toolCallId,
        name: event.title,
        raw_input: '{}',
        input: {},
        is_input_complete: false,
        thought_signature: null,
      };
      if (!previous) {
        turn.tools.set(event.tool, tool);
        agent.content.push({ ToolUse: tool });
      }
      tool.name = event.title;
      tool.is_input_complete =
        event.status === 'completed' || event.status === 'failed';
      agent.tool_results[toolCallId] = {
        tool_use_id: toolCallId,
        tool_name: tool.name,
        is_error: event.status === 'failed',
        content: { Text: '' },
      };
      update = previous
        ? {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            title: event.title,
            status: event.status,
          }
        : {
            sessionUpdate: 'tool_call',
            toolCallId,
            title: event.title,
            status: event.status,
          };
    } else {
      update = {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: replyText },
      };
      turn.response = this.artifact(replyText);
      agent.content.push({ Text: replyText });
    }
    this.updates++;
    session.events.push({
      seq: session.events.length + 1,
      at: event.at,
      direction: 'inbound',
      message: {
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: event.sessionId, update },
      },
    });
  }

  private conversation(turn: Turn) {
    return {
      sessionId: turn.session.binding.bundleId,
      messageStart: turn.messageStart,
      messageEnd: turn.messageEnd,
      eventStartSeq: turn.eventStartSeq,
      eventEndSeq: turn.eventEndSeq,
    };
  }

  private finish(turn: Turn, at: string, outcome: Outcome) {
    turn.finishedAt = at;
    turn.outcome = outcome;
    turn.eventEndSeq = turn.session.events.length;
    turn.messageEnd = turn.session.messages.length - 1;
    this.active.delete(turn.session.binding.acpSessionId);
    const payload = {
      conversation: this.conversation(turn),
      promptArtifact: turn.promptArtifact,
      ...(turn.response && { rawResponseArtifact: turn.response }),
      outputInline: this.turnIdentity(turn),
    };
    if (turn.response)
      this.trace(at, 'acp', 'acp_response_parsed', payload, turn);
    this.trace(
      at,
      'node',
      'node_outcome',
      {
        ...payload,
        nodeType: 'acp',
        outcome,
        durationMs: Math.max(0, Date.parse(at) - Date.parse(turn.startedAt)),
      },
      turn,
    );
  }

  private turnIdentity(turn: Turn) {
    const { acpSessionId, agentSessionId, acpxRecordId } = turn.session.binding;
    return {
      acpSessionId,
      agentSessionId,
      acpxRecordId,
      turnId: turn.turnId,
      ...(turn.agentIds.size && { collaboratingAgentIds: [...turn.agentIds] }),
    };
  }

  async publish(root: string, status: RunStatus, interrupted = false) {
    const finishedAt = new Date().toISOString();
    for (const turn of this.active.values()) {
      this.finish(
        turn,
        finishedAt,
        status === 'timed_out' ? 'timed_out' : 'cancelled',
      );
    }
    this.trace(
      finishedAt,
      'run',
      status === 'completed' ? 'run_completed' : 'run_failed',
      { status },
    );
    const steps = [...this.turns.values()].map((turn) => ({
      attemptId: turn.attemptId,
      nodeId: turn.nodeId,
      nodeType: 'acp',
      outcome: turn.outcome,
      startedAt: turn.startedAt,
      finishedAt: turn.finishedAt,
      promptText: null,
      rawText: null,
      output: this.turnIdentity(turn),
      session: turn.session.binding,
      agent: null,
      trace: {
        sessionId: turn.session.binding.bundleId,
        promptArtifact: turn.promptArtifact,
        ...(turn.response && { rawResponseArtifact: turn.response }),
        conversation: this.conversation(turn),
      },
    }));
    const sessions = [...this.sessions.values()].map(
      ({ binding, events, createdAt, messages }) => {
        const directory = `sessions/${binding.bundleId}`;
        const bindingPath = `${directory}/binding.json`;
        const recordPath = `${directory}/record.json`;
        const eventsPath = `${directory}/events.ndjson`;
        this.files.set(bindingPath, JSON.stringify(binding));
        this.files.set(
          recordPath,
          JSON.stringify({
            schema: 'acpx.session.v1',
            acpSessionId: binding.acpSessionId,
            acpxRecordId: binding.acpxRecordId,
            agentSessionId: binding.agentSessionId,
            name: binding.name,
            createdAt,
            lastSeq: events.length,
            messages,
          }),
        );
        this.files.set(eventsPath, ndjson(events));
        return {
          id: binding.bundleId,
          handle: binding.handle,
          bindingPath,
          recordPath,
          eventsPath,
        };
      },
    );
    const identity = {
      runId: this.runId,
      flowName,
      runTitle: this.runTitle,
      startedAt: this.startedAt,
      finishedAt,
      status,
    };
    const summary = {
      ...identity,
      updatedAt: finishedAt,
      ...(status !== 'completed' && {
        error: interrupted
          ? 'ACP investigation interrupted'
          : 'ACP investigation did not pass; check private run diagnostics',
      }),
      ...(this.truncated && {
        statusDetail:
          'Replay records are incomplete; check private run diagnostics.',
      }),
    };
    const results = Object.fromEntries(
      steps.map(
        ({ nodeId, attemptId, nodeType, startedAt, finishedAt, outcome }) => [
          nodeId,
          {
            nodeId,
            attemptId,
            nodeType,
            startedAt,
            finishedAt,
            outcome,
            durationMs: Math.max(
              0,
              Date.parse(finishedAt!) - Date.parse(startedAt),
            ),
          },
        ],
      ),
    );
    this.files.set(
      paths.flow,
      JSON.stringify({
        schema: 'acpx.flow-definition-snapshot.v1',
        name: flowName,
        startAt: steps[0]?.nodeId ?? '',
        edges: this.edges,
        nodes: Object.fromEntries(
          steps.map(({ nodeId }) => [
            nodeId,
            {
              nodeType: 'acp',
              session: {},
              cwd: { mode: 'default' },
              hasPrompt: true,
            },
          ]),
        ),
      }),
    );
    this.files.set(paths.trace, ndjson(this.events));
    const sessionBindings = Object.fromEntries(
      [...this.sessions.values()].map(({ binding }) => [binding.key, binding]),
    );
    this.files.set(
      paths.runProjection,
      JSON.stringify({
        ...summary,
        input: null,
        outputs: {},
        results,
        steps,
        sessionBindings,
      }),
    );
    this.files.set(paths.liveProjection, JSON.stringify(summary));
    this.files.set(paths.stepsProjection, JSON.stringify(steps));
    this.files.set(
      'manifest.json',
      JSON.stringify({
        ...identity,
        schema: 'acpx.flow-run-bundle.v1',
        traceSchema: 'acpx.flow-trace-event.v1',
        paths,
        sessions,
      }),
    );
    await mkdir(root, { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(
      path.join(path.dirname(path.resolve(root)), '.replay-pending-'),
    );
    const destination = path.join(root, this.runId);
    try {
      for (const directory of [paths.sessionsDir, paths.artifactsDir]) {
        await mkdir(path.join(staging, directory), { mode: 0o700 });
      }
      for (const [file, content] of this.files) {
        const target = path.join(staging, file);
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, content, { mode: 0o600 });
      }
      await rename(staging, destination);
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      throw error;
    }
    return destination;
  }
}
