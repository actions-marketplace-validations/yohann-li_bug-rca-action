const path = require('node:path');
const { bounded } = require('./acpx-session-shared.cjs');

function validAgent(value) {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)
  );
}

function agentName(raw) {
  const agent = typeof raw === 'string' && raw.trim();
  if (!validAgent(agent))
    throw Error('Invalid BUG_RCA_AGENT: specify an acpx agent name.');
  return agent.toLowerCase();
}

function agentEnvironment(name, command) {
  return {
    BUG_RCA_AGENT: agentName(name),
    ...(command !== undefined && { BUG_RCA_ACP_AGENT_COMMAND: command }),
  };
}

function isolatedHome(home) {
  return { HOME: home, USERPROFILE: home };
}

function configuredAdapter(env, injectedAdapter) {
  let adapter = injectedAdapter;
  if (env.BUG_RCA_ACP_AGENT_COMMAND !== undefined) {
    let configured;
    try {
      configured = JSON.parse(env.BUG_RCA_ACP_AGENT_COMMAND);
    } catch {}
    if (
      !Array.isArray(configured) ||
      !configured.length ||
      !bounded(configured[0], 32768) ||
      !configured.every(
        (value) => typeof value === 'string' && !value.includes('\0'),
      )
    )
      throw Error(
        'BUG_RCA_ACP_AGENT_COMMAND must be a JSON array of strings starting with an executable',
      );
    adapter ??= configured;
  }
  return adapter;
}

function provider(env, dir, { adapter: injectedAdapter, scoped = false } = {}) {
  const agent = agentName(env.BUG_RCA_AGENT);
  const adapter = configuredAdapter(env, injectedAdapter);
  const stateDirectory = path.join(dir, 'agent-state');
  return {
    agent,
    stateDirectory,
    agentProcessEnv: isolatedHome(stateDirectory),
    ...(adapter ? { adapter } : {}),
    ...(scoped
      ? {
          inlineTaskGuidance: true,
          scopeInstruction:
            'Call the rca_context MCP get_context tool first for the task guidance. Use only rca_context tools and native collaboration to read evidence, coordinate the investigation as needed, and run approved follow-up checks.',
        }
      : {}),
  };
}

module.exports = {
  agentName,
  validAgent,
  agentEnvironment,
  isolatedHome,
  provider,
};
