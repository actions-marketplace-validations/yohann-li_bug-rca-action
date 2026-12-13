const { iso, matches, uuid } = require('./acpx-session-shared.cjs');
const { toolName, toolInput } = require('./acpx-session-tools.cjs');

const knownTools = new Set([
  'Read',
  'Grep',
  'Glob',
  'Write',
  'Edit',
  'Bash',
]);
const toolStatuses = new Set(['pending', 'in_progress', 'completed', 'failed']);

// Only lifecycle metadata crosses the replay boundary. Keep full values in diagnostics.
function createReplayEvents(emit, nativeCollaborationProvider) {
  const turns = new Map();
  const publish = (kind, details) => emit({
    type: 'sessions.replay',
    replay: { kind, at: iso(), ...details },
  });
  return (name, data) => {
    const { sessionId, turnId } = data;
    if (name === 'acp.session_started') {
      const { agentId, acpxRecordId: recordId } = data;
      publish('session', { sessionId, role: 'entry', agentId, recordId });
    } else if (name === 'acp.turn_started') {
      turns.set(turnId, { output: false, tools: new Map(), agentIds: new Set() });
      publish('turn', { sessionId, turnId });
    } else if (name === 'acp.turn_finished') {
      turns.delete(turnId);
      publish('finish', { sessionId, turnId, status: data.status });
    } else if (name === 'acp.event') {
      const turn = turns.get(turnId);
      if (!turn) return;
      const { event } = data;
      if (event.type === 'text_delta' && event.stream !== 'thought' && !event.isMeta && !turn.output) {
        turn.output = true;
        publish('output', { sessionId, turnId });
      }
      const toolId = event.toolCallId;
      if (
        !['tool_call', 'tool_call_update'].includes(event.type) ||
        typeof toolId !== 'string' || !toolId
      ) return;
      const existing = turn.tools.get(toolId);
      const status = toolStatuses.has(event.status) ? event.status
        : event.status === 'cancelled' ? 'failed' : existing?.status ?? 'in_progress';
      const tool = existing?.tool ?? turn.tools.size + 1;
      const name = toolName(event) ?? existing?.name;
      const input = toolInput(event, name);
      const provider = nativeCollaborationProvider?.(name, input);
      const title =
        (existing?.title !== 'Tool' ? existing?.title : undefined) ??
        (knownTools.has(name) ? name
          : provider ? 'Agent'
          : name?.startsWith('mcp__rca_context__') ? 'rca_context'
          : name?.startsWith('mcp__playwright__') ? 'Playwright' : 'Tool');
      const agentIds = [];
      if (title === 'Agent' && provider === 'codex') {
        // The adapter can first report the receiving threads on an update.
        const receivers = Array.isArray(input.receiverThreadIds) ? input.receiverThreadIds.slice(0, 256) : [];
        const ids = [input.senderThreadId, input.agentThreadId, ...receivers];
        for (const id of ids) {
          if (turn.agentIds.size >= 256) break;
          if (id === sessionId || !matches(uuid, id) || turn.agentIds.has(id)) continue;
          turn.agentIds.add(id);
          agentIds.push(id);
        }
      }
      if (existing?.status === status && existing.title === title && !agentIds.length) return;
      turn.tools.set(toolId, { tool, name, status, title });
      publish('tool', { sessionId, turnId, tool, status, title, ...(agentIds.length && { agentIds }) });
    }
  };
}

module.exports = { createReplayEvents };
