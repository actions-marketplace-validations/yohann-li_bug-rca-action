const { iso, matches, uuid } = require('./acpx-session-shared.cjs');
const { toolName, toolInput, collaboration } = require('./adapter-events.cjs');

const knownTools = new Set([
  'Read',
  'Grep',
  'Glob',
  'Write',
  'Edit',
  'Bash',
]);
const toolStatuses = new Set(['pending', 'in_progress', 'completed', 'failed']);

// Adapter metadata is a display hint only. It cannot authorize a tool.
function displayHint(meta) {
  if (!meta || typeof meta !== 'object') return;
  const hints = new Set(Object.values(meta).map((value) => value?.toolName)
    .filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim()));
  if (hints.size === 1) return hints.values().next().value;
}

// Only lifecycle metadata crosses the replay boundary. Keep full values in diagnostics.
function createReplayEvents(emit) {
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
      const hint = displayHint(event._meta);
      const activity = collaboration(name, input) ??
        (!knownTools.has(name) && !name?.startsWith('mcp__') && collaboration(hint, input));
      const title =
        (existing?.title !== 'Tool' ? existing?.title : undefined) ??
        (knownTools.has(name) ? name
          : activity ? 'Agent'
          : name?.startsWith('mcp__rca_context__') ? 'rca_context'
          : name?.startsWith('mcp__playwright__') ? 'Playwright'
          : knownTools.has(hint) ? hint : 'Tool');
      const agentIds = [];
      if (title === 'Agent' && activity) {
        // A later update may be the first event containing receiving threads.
        for (const id of activity.threadIds) {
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
