const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { bounded, digest, RunFailure } = require('./acpx-session-shared.cjs');

const { toolName, toolInput } = require('./adapter-events.cjs');

function createToolEvents({
  analysis,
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
        // A pending request can still be denied by scopedPermission.
        const awaitingPermission = call.status === 'pending' && !call.permissionObserved;
        if (
          (call.observedRejected || call.permissionRejected) &&
          !awaitingPermission &&
          !['failed', 'cancelled'].includes(call.status)
        ) {
          rejectRun(
            'acpx_execution_failed',
            'ACP agent attempted a tool outside the scoped RCA interface',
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
      const tool = correlated
        ? { ...raw.toolCall, name: mcpName, kind: undefined, rawInput: observed.observedInput }
        : raw.toolCall;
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
        mcpApproval,
        correlated: !!correlated,
        ...decision,
      });
      return { outcome: decision.allowed ? 'allow_once' : 'reject_once' };
    } catch {
      return { outcome: 'reject_once' };
    }
  }

  return { calls, applyTool, saveProfileReads, scopedPermission };
}

module.exports = { createToolEvents };
