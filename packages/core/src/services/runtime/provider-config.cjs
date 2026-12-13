const names = {
  claude: 'BUG_RCA_CLAUDE',
  codex: 'BUG_RCA_OPENAI',
};

function providerSettings(rawAgent) {
  const agent = rawAgent?.trim() || 'claude';
  if (!Object.hasOwn(names, agent))
    throw Error('Invalid BUG_RCA_AGENT: set it to claude or codex.');
  const prefix = names[agent];
  return {
    agent,
    apiKey: prefix + '_API_KEY',
    baseUrl: prefix + '_BASE_URL',
    model: prefix + '_MODEL',
  };
}

function validateProviderUrl(raw, name) {
  const value = raw?.trim();
  if (!value)
    throw Error(`Missing ${name}: configure the explicit model service URL.`);
  let url;
  try {
    url = new URL(value);
  } catch {}
  if (
    !/^https?:\/\//i.test(value) ||
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    /[?#\r\n\0]/.test(value)
  )
    throw Error(`Invalid ${name}: use an HTTP(S) URL without credentials, query or fragment.`);
  return url;
}

function codexEffort(raw) {
  const effort = raw?.trim();
  if (effort && !['low', 'medium', 'high', 'xhigh'].includes(effort))
    throw Error('Invalid BUG_RCA_CODEX_EFFORT: use low, medium, high or xhigh.');
  return effort || undefined;
}

function codexAuthMode(raw) {
  const mode = raw?.trim() || 'api-key';
  if (mode !== 'api-key' && mode !== 'local')
    throw Error('Invalid BUG_RCA_CODEX_AUTH: set it to api-key or local.');
  return mode;
}

module.exports = { providerSettings, validateProviderUrl, codexEffort, codexAuthMode };
