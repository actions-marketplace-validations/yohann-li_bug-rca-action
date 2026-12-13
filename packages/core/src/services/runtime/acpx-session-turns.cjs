const { randomUUID } = require('node:crypto');
const {
  bounded,
  matches,
  uuid,
  iso,
  maxReport,
  RunFailure,
} = require('./acpx-session-shared.cjs');

const agent = 'rca';

function createSessionTurns({
  getRuntime,
  task,
  config,
  context,
  workspace,
  sessions,
  manifest,
  signal,
  check,
  remaining,
  record,
  archiveManifest,
  applyTool,
}) {
  const sessionIds = new Set();

  async function ensure(sessionKey, mode, cwd) {
    check();
    const handle = await getRuntime().ensureSession({
      sessionKey,
      agent,
      mode,
      ...(cwd ? { cwd } : {}),
      sessionOptions: { model: task.model },
    });
    check();
    const sessionId = handle.backendSessionId;
    if (
      !bounded(sessionId, 256) ||
      /[\p{Cc}\s]/u.test(sessionId) ||
      sessionIds.has(sessionId)
    )
      throw new RunFailure(
        'acpx_session_invalid',
        'ACP adapter returned a missing or duplicate session ID',
      );
    sessionIds.add(sessionId);
    return { handle, sessionId };
  }

  async function begin({ sessionKey, name }) {
    const cwd = workspace;
    const { handle, sessionId } = await ensure(sessionKey, 'persistent', cwd);
    if (config.agent !== 'codex' && !context.executionPolicy.policy.testSelection) {
      try {
        await getRuntime().setMode({
          handle,
          mode: 'bypassPermissions',
          signal,
          assertActive: check,
        });
      } catch (error) {
        if (
          config.useDefault ||
          (error.code !== 'ACP_BACKEND_UNSUPPORTED_CONTROL' &&
            !/unsupported|not supported|not implemented|method not found|does not (?:support|advertise)|unavailable|unknown mode/i.test(
              error.message,
            ))
        )
          throw error;
      }
    }
    check();
    if (!matches(uuid, sessionId) && config.useDefault && config.agent === 'claude')
      throw new RunFailure(
        'acpx_session_invalid',
        'Claude ACP adapter returned an invalid session UUID',
      );
    const entry = {
      sessionKey,
      sessionId,
      ...(handle.agentSessionId !== sessionId &&
        bounded(handle.agentSessionId, 256) &&
        !/[\p{Cc}\s]/u.test(handle.agentSessionId) && {
          agentId: handle.agentSessionId,
        }),
      name,
      role: 'entry',
      createdAt: iso(),
      status: 'starting',
      turns: 0,
      lastOutputPreview: '',
      error: null,
    };
    const session = { entry, handle, output: '', pending: null };
    manifest.entrySessionId = sessionId;
    manifest.sessions.push(entry);
    sessions.set(sessionKey, session);
    archiveManifest();
    record('acp.session_started', {
      ...entry,
      ...(cwd ? { cwd } : {}),
      acpxRecordId: handle.acpxRecordId,
      analysisId: task.analysisId,
      invocationId: task.invocationId,
    });
    return session;
  }

  async function turnOutput(
    handle,
    sessionId,
    turnId,
    prompt,
    attachments,
    onEvent,
    onPermissionRequest,
  ) {
    check();
    const turn = getRuntime().startTurn({
      handle,
      text: prompt,
      attachments,
      mode: 'prompt',
      requestId: turnId,
      timeoutMs: remaining(),
      signal,
      assertActive: check,
      onPermissionRequest,
    });
    let output = '';
    let needsBreak = false;
    let streamError;
    const stream = (async () => {
      try {
        for await (const event of turn.events) {
          record('acp.event', { sessionId, turnId, event });
          onEvent(event);
          if (event.type === 'text_delta' && event.stream !== 'thought') {
            if (event.text) {
              if (
                needsBreak &&
                output &&
                !output.endsWith('\n') &&
                !event.text.startsWith('\n')
              ) {
                output += '\n\n';
              }
              needsBreak = false;
              output += event.text;
            }
            if (output.length > maxReport)
              throw new RunFailure(
                'final_report_invalid',
                'ACP output exceeds the report limit',
              );
          } else if (
            output &&
            (event.type === 'tool_call' ||
              event.type === 'tool_call_update' ||
              (event.type === 'text_delta' && event.stream === 'thought'))
          ) {
            needsBreak = true;
          }
        }
      } catch (error) {
        streamError = error;
        await turn.cancel({ reason: 'RCA turn rejected' }).catch(() => {});
      }
    })();
    const [outcome] = await Promise.all([turn.result, stream]);
    if (streamError) throw streamError;
    check();
    if (outcome.status !== 'completed' || outcome.stopReason !== 'end_turn') {
      const error = new RunFailure(
        'acpx_execution_failed',
        outcome.error?.message || 'ACP turn did not finish with end_turn',
      );
      error.cancelled = outcome.status === 'cancelled';
      throw error;
    }
    return output;
  }

  function start(session, prompt) {
    const { entry, handle } = session;
    if (config.scopeInstruction) prompt += '\n\n' + config.scopeInstruction;
    if (config.entryScopeInstruction)
      prompt += '\n\n' + config.entryScopeInstruction;
    const turnId = randomUUID();
    session.turnId = turnId;
    entry.turns++;
    entry.status = 'running';
    session.output = '';
    archiveManifest();
    record('acp.turn_started', {
      sessionId: entry.sessionId,
      turnId,
      prompt,
    });
    session.pending = (async () => {
      let turnFailure;
      try {
        session.output = await turnOutput(
          handle,
          entry.sessionId,
          turnId,
          prompt,
          undefined,
          (event) => {
            if (event.type === 'tool_call' || event.type === 'tool_call_update')
              applyTool(event, entry, turnId);
          },
        );
        if (entry.turns === 1) session.firstOutput = session.output;
        entry.status = 'idle';
        entry.lastOutputPreview = session.output.slice(0, 2000);
      } catch (error) {
        turnFailure = error;
        entry.status =
          signal.aborted || error.cancelled ? 'cancelled' : 'failed';
        entry.error = error.message.slice(0, 2000);
      } finally {
        record('acp.turn_finished', {
          sessionId: entry.sessionId,
          turnId,
          status: entry.status,
          error: entry.error,
        });
        archiveManifest();
      }
      return turnFailure;
    })();
    return session.pending;
  }

  return { ensure, begin, turnOutput, start };
}

module.exports = { agent, createSessionTurns };
