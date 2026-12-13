// Read-only ACP transcript projection. Raw logs remain unchanged.
function readAcpReports(text, sessionId) {
  const sessions = new Map(), requests = new Map(), unparsedLines = [];
  let unattributedChunks = 0;
  const get = id => {
    if (!sessions.has(id)) sessions.set(id, { sessionId: id, messages: [], turns: [], errors: [] });
    return sessions.get(id);
  };
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { unparsedLines.push(index + 1); continue; }
    if (!row || typeof row !== 'object' || Array.isArray(row)) { unparsedLines.push(index + 1); continue; }
    if (row.method === 'session/prompt' && row.id !== undefined && row.id !== null && typeof row.params?.sessionId === 'string') {
      requests.set(row.id, row.params.sessionId);
      get(row.params.sessionId);
    }
    const update = row.params?.update;
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
      const id = row.params.sessionId;
      if (typeof id !== 'string' || !id) { unattributedChunks++; continue; }
      const session = get(id);
      const messageId = typeof update.messageId === 'string' ? update.messageId : null;
      // Only real message IDs can join non-contiguous chunks. No text deduplication.
      let message = messageId ? session.messages.find(m => m.messageId === messageId) : null;
      if (!message) { message = { messageId, chunks: [] }; session.messages.push(message); }
      message.chunks.push({ line: index + 1, text: update.content.text });
    }
    const id = requests.get(row.id);
    if (id && row.result?.stopReason) get(id).turns.push({ line: index + 1, stopReason: row.result.stopReason });
    if (row.error) {
      if (id) get(id).errors.push({ line: index + 1, error: row.error });
      else for (const session of sessions.values()) session.errors.push({ line: index + 1, error: row.error });
    }
  }
  if (sessionId && !sessions.has(sessionId)) throw Error('Specified real sessionId was not found; check the raw session/prompt and session/update events');
  return {
    unparsedLines, unattributedChunks,
    sessions: [...sessions.values()].filter(s => !sessionId || s.sessionId === sessionId).map(s => ({
      ...s,
      messages: s.messages.map(m => ({ ...m, text: m.chunks.map(c => c.text).join('') })),
      body: s.messages.flatMap(m => m.chunks).sort((a, b) => a.line - b.line).map(c => c.text).join(''),
      complete: s.messages.length > 0 && s.turns.length > 0 && s.turns.every(t => t.stopReason === 'end_turn') && s.errors.length === 0 && unattributedChunks === 0,
    })),
  };
}
module.exports = { readAcpReports };
if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--input' || args[2] !== '--session' || !args[3])
      throw Error('Usage: node acp-reports.cjs --input <raw-stdout-log> --session <real-sessionId>');
    const result = readAcpReports(require('node:fs').readFileSync(args[1], 'utf8'), args[3]);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
}
