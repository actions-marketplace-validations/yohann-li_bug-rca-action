const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { bounded, digest, RunFailure } = require('./acpx-session-shared.cjs');

function mcpInputName(input) {
  if (['rca_context', 'playwright'].includes(input?.server) &&
      typeof input.tool === 'string' && Object.hasOwn(input, 'arguments') &&
      Object.keys(input).every((key) => ['server', 'tool', 'arguments'].includes(key)))
    return `mcp__${input.server}__${input.tool}`;
}

function toolName(event) {
  const { title = '', kind, rawInput } = event;
  const metaName = event._meta?.claudeCode?.toolName;
  const explicit = event.name || (typeof metaName === 'string' ? metaName.trim() : undefined);
  const mcp = /^(rca_context|playwright): ([a-z_]+)$/.exec(title);
  if (mcp && rawInput?.server === mcp[1] && rawInput.tool === mcp[2]) {
    const name = 'mcp__' + mcp[1] + '__' + mcp[2];
    if ((!kind || kind === 'execute' || kind === 'other') &&
        (!explicit || explicit === name) && mcpInputName(rawInput) === name)
      return name;
  }
  if (kind === 'execute' || title === 'Bash' || explicit === 'Bash') return 'Bash';
  if (title === 'PowerShell' || explicit === 'PowerShell') return 'PowerShell';
  if (explicit === 'Write' || explicit === 'Edit') return explicit;
  if (title === 'Write' || title === 'Edit') return title;
  if (['delete', 'move', 'fetch'].includes(kind)) return 'Unmanaged ' + kind;
  if (kind === 'edit') {
    if (/^Write(?: |$)/.test(title)) return 'Write';
    if (/^Edit(?: |$)/.test(title) &&
        (title !== 'Edit notebook' || rawInput?.file_path)) return 'Edit';
    return 'Unmanaged edit';
  }
  if (/^mcp\./.test(title)) return title;
  if (explicit) return explicit;
  if (kind === 'read' && /^Read(?: |$)/.test(title)) return 'Read';
  if (kind === 'search' && /^grep(?: |$)/.test(title)) return 'Grep';
  if (kind === 'search' && /^Find(?: |$)/.test(title)) return 'Glob';
  // Streamed updates can change the display title as arguments arrive.
  if (event.tag === 'tool_call_update') return undefined;
  // acpx can omit Claude's metadata and deliver only the adapter's display title.
  if (kind === 'think') {
    if (typeof rawInput?.description === 'string' &&
        typeof rawInput.prompt === 'string' &&
        (title === rawInput.description || title.startsWith(rawInput.description + ' (')))
      return 'Agent';
    if (/^Update TODOs(?:$|: )/.test(title)) return 'TodoWrite';
    if (/^Create task(?:$|: )/.test(title)) return 'TaskCreate';
    if (/^Update task(?:$|: )/.test(title)) return 'TaskUpdate';
    if (title === 'List tasks') return 'TaskList';
  }
  return title === 'tool call' ? undefined : title;
}

function toolInput(event, name = toolName(event)) {
  const input = event.rawInput;
  return name && name === mcpInputName(input) ? input.arguments : input;
}

function createToolEvents({
  analysis,
  config,
  dir,
  task,
  executionEvidence,
  sessions,
  signal,
  check,
  rejectRun,
  record,
}) {
  const calls = new Map();
  const profileReads = [];

  function applyTool(event, entry, turnId, permission = false) {
    const id = event.toolCallId;
    if (!bounded(id, 1000)) {
      if (event.tag === 'tool_call_update') return;
      throw new RunFailure(
        'acpx_execution_failed',
        'ACP tool call is missing its ID',
      );
    }
    const key = JSON.stringify([entry.sessionId, turnId, id]);
    let call = calls.get(key);
    if (!call) {
      call = { id, sessionId: entry.sessionId, turnId };
      calls.set(key, call);
      if (calls.size > task.maxToolCalls) {
        rejectRun('tool_limit', 'Global ACP tool-call budget exceeded');
        check();
      }
    }
    const name = toolName(event) ?? (!permission ? call.observedName : undefined);
    const input = toolInput(event, name);
    if (name && (permission || !call.permissionObserved)) call.name = name;
    if (input != null && (permission || !call.permissionObserved))
      call.input = input;
    if (permission) call.permissionObserved = true;
    if (event.status !== undefined) call.status = event.status;
    if (!permission) {
      call.observedName = name;
      if (input != null) call.observedInput = input;
      if (name || event.tag !== 'tool_call_update') {
        call.observedRejected ||= !executionEvidence.scopedToolDecision(
          analysis.context, dir, name, call.observedInput,
        ).allowed;
        if (config.strictScopedTools && call.observedRejected) {
          rejectRun(
            'acpx_execution_failed',
            'Codex ACP attempted a tool outside the scoped RCA interface',
          );
          check();
        }
      }
    }
    const profile = analysis.context.projectProfiles.find((item) =>
      item.files.some((file) => file.file === call.input?.file_path),
    );
    if (
      call.name === 'Read' &&
      call.status === 'completed' &&
      profile &&
      !call.profileRead
    ) {
      const file = profile.files.find(
        (file) => file.file === call.input.file_path,
      );
      const stat = fs.lstatSync(file.file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.size > 65536 ||
        digest(fs.readFileSync(file.file)) !== file.sha256
      )
        throw Error('Project profile changed after its snapshot was delivered');
      const read = {
        sessionId: entry.sessionId,
        turnId,
        toolCallId: id,
        repoKey: profile.repoKey,
        profileSha256: profile.sha256,
        file: file.path,
        fileSha256: file.sha256,
        offset: call.input.offset ?? null,
        limit: call.input.limit ?? null,
      };
      call.profileRead = true;
      profileReads.push(read);
      record('project_profile.read', read);
      saveProfileReads();
    }
    return call;
  }

  function saveProfileReads() {
    analysis.evidenceJson('project-profile-reads', {
      schemaVersion: 2,
      analysisId: task.analysisId,
      invocationId: task.invocationId,
      reads: profileReads,
    });
  }

  async function scopedPermission({ sessionId, raw }) {
    try {
      check();
      const session = [...sessions.values()].find(
        ({ entry, handle }) =>
          entry.status === 'running' &&
          (entry.sessionId === sessionId ||
            handle.backendSessionId === sessionId),
      );
      if (!session) return { outcome: 'reject_once' };
      const { entry, turnId } = session;
      const mcpApproval =
        raw._meta?.is_mcp_tool_approval === true &&
        raw.toolCall.title == null &&
        raw.toolCall.rawInput == null;
      let observed;
      if (mcpApproval) {
        const key = JSON.stringify([
          entry.sessionId,
          turnId,
          raw.toolCall.toolCallId,
        ]);
        const until = Math.min(task.deadline, Date.now() + 250);
        for (;;) {
          observed = calls.get(key);
          if (observed?.observedName || Date.now() >= until) break;
          await delay(5, undefined, { signal });
        }
        check();
      }
      const mcpName = observed?.observedName;
      const correlated = mcpName?.startsWith('mcp__rca_context__');
      const tool = {
        ...raw.toolCall,
        ...(correlated
          ? { name: mcpName, kind: undefined, rawInput: observed.observedInput }
          : {
              name:
                raw.toolCall.name ?? raw.toolCall._meta?.claudeCode?.toolName,
            }),
      };
      const name = toolName(tool);
      const call = applyTool(tool, entry, turnId, true);
      const requested = executionEvidence.scopedToolDecision(
        analysis.context,
        dir,
        name,
        toolInput(tool, name),
      );
      const decision = call.observedRejected
        ? { allowed: false, reason: 'The observed ACP tool is outside the scoped RCA interface.' }
        : requested;
      call.permissionRejected ||= !decision.allowed;
      record('acp.permission', {
        sessionId: entry.sessionId,
        turnId,
        toolCallId: call.id,
        name,
        ...(config.strictScopedTools
          ? { mcpApproval, correlated: !!correlated }
          : {}),
        ...decision,
      });
      return { outcome: decision.allowed ? 'allow_once' : 'reject_once' };
    } catch {
      return { outcome: 'reject_once' };
    }
  }

  return { calls, applyTool, saveProfileReads, scopedPermission };
}

module.exports = { toolName, toolInput, createToolEvents };
