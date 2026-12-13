function mcpInputName(input) {
  if (
    ['rca_context', 'playwright'].includes(input?.server) &&
    typeof input.tool === 'string' &&
    Object.hasOwn(input, 'arguments') &&
    Object.keys(input).every((key) =>
      ['server', 'tool', 'arguments'].includes(key),
    )
  )
    return `mcp__${input.server}__${input.tool}`;
}

function toolName(event) {
  const { title = '', kind, rawInput } = event;
  const explicit = [event.name, event.toolName].find(
    (value) => typeof value === 'string' && value.trim(),
  );
  const mcp = /^(rca_context|playwright): ([a-z_]+)$/.exec(title);
  if (mcp && rawInput?.server === mcp[1] && rawInput.tool === mcp[2]) {
    const name = 'mcp__' + mcp[1] + '__' + mcp[2];
    if (
      (!kind || kind === 'execute' || kind === 'other') &&
      (!explicit || explicit === name) &&
      mcpInputName(rawInput) === name
    )
      return name;
  }
  if (kind === 'execute' || title === 'Bash' || explicit === 'Bash')
    return 'Bash';
  if (title === 'PowerShell' || explicit === 'PowerShell') return 'PowerShell';
  if (explicit === 'Write' || explicit === 'Edit') return explicit;
  if (title === 'Write' || title === 'Edit') return title;
  if (['delete', 'move', 'fetch'].includes(kind)) return 'Unmanaged ' + kind;
  if (kind === 'edit') {
    if (/^Write(?: |$)/.test(title)) return 'Write';
    if (
      /^Edit(?: |$)/.test(title) &&
      (title !== 'Edit notebook' || rawInput?.file_path)
    )
      return 'Edit';
    return 'Unmanaged edit';
  }
  if (/^mcp\./.test(title)) return title;
  if (explicit) return explicit;
  if (kind === 'read' && /^Read(?: |$)/.test(title)) return 'Read';
  if (kind === 'search' && /^grep(?: |$)/.test(title)) return 'Grep';
  if (kind === 'search' && /^Find(?: |$)/.test(title)) return 'Glob';
  // Streamed updates can change the display title as arguments arrive.
  if (event.tag === 'tool_call_update') return undefined;
  // Some adapters only send a display title.
  if (kind === 'think') {
    if (
      typeof rawInput?.description === 'string' &&
      typeof rawInput.prompt === 'string' &&
      (title === rawInput.description ||
        title.startsWith(rawInput.description + ' ('))
    )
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

const taskTools = new Set([
  'Agent',
  'Task',
  'SendMessage',
  'TeamCreate',
  'TeamDelete',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'TaskStop',
  'TaskOutput',
  'ListAgents',
  'TodoWrite',
]);
const threadTools = new Set([
  'spawnAgent',
  'sendInput',
  'resumeAgent',
  'wait',
  'closeAgent',
]);

function collaboration(name, input) {
  if (
    input != null &&
    (typeof input !== 'object' ||
      Array.isArray(input) ||
      ['command', 'file_path', 'path', 'url', 'query'].some((key) =>
        Object.hasOwn(input, key),
      ))
  )
    return;
  if (taskTools.has(name)) return { threadIds: [] };
  const threads =
    threadTools.has(name) &&
    typeof input?.senderThreadId === 'string' &&
    Array.isArray(input.receiverThreadIds);
  const activity =
    /^(Start|Interact with|Interrupt|Complete) subagent /.test(name ?? '') &&
    typeof input?.agentThreadId === 'string' &&
    typeof input.agentPath === 'string' &&
    ['started', 'interacted', 'interrupted', 'completed'].includes(
      input.activityKind,
    );
  if (!threads && !activity) return;
  const receivers = Array.isArray(input.receiverThreadIds)
    ? input.receiverThreadIds.slice(0, 256)
    : [];
  return {
    threadIds: [input.senderThreadId, input.agentThreadId, ...receivers],
  };
}

module.exports = { toolName, toolInput, collaboration };
