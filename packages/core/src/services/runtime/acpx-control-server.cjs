const http = require('node:http');
const { timingSafeEqual } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { object } = require('./acpx-session-shared.cjs');

async function listenControl(token, dispatch) {
  const authorization = Buffer.from('Bearer ' + token);
  const server = http.createServer(async (req, res) => {
    const actual = Buffer.from(req.headers.authorization ?? '');
    const respond = (code, data) => {
      if (res.destroyed) return;
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (
      actual.length !== authorization.length ||
      !timingSafeEqual(actual, authorization)
    ) {
      req.resume();
      respond(401, { error: 'Unauthorized RCA control request' });
      return;
    }
    try {
      if (req.method !== 'POST') throw Error('Expected POST');
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) throw Error('RCA control request too large');
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!object(body)) throw Error('Invalid RCA control request');
      respond(200, await dispatch(req.url, body));
    } catch (error) {
      respond(400, { error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, url: 'http://127.0.0.1:' + server.address().port };
}

function createControlDispatcher({
  sessions,
  evidence,
  calls,
  signal,
  check,
  isClosing,
  record,
}) {
  const observed = new Set();

  function hasActiveEntryCall(caller, toolName, matchArgs) {
    const expectedName = 'mcp__rca_context__' + toolName;
    for (const call of calls.values()) {
      if (
        call.sessionId === caller.entry.sessionId &&
        call.turnId === caller.turnId &&
        call.name === expectedName &&
        !['completed', 'failed', 'cancelled'].includes(call.status) &&
        (!matchArgs || matchArgs(call.observedInput ?? call.input))
      )
        return true;
    }
    return false;
  }

  async function isEntryToolCall(caller, toolName, matchArgs) {
    if (hasActiveEntryCall(caller, toolName, matchArgs)) return true;
    const until = Date.now() + 60;
    while (Date.now() < until) {
      await delay(5, undefined, { signal });
      check();
      if (isClosing()) throw Error('ACP invocation is closing');
      if (hasActiveEntryCall(caller, toolName, matchArgs)) return true;
    }
    return false;
  }

  async function dispatch(route, body) {
    check();
    if (isClosing()) throw Error('ACP invocation is closing');
    const caller = sessions.get(body.callerSessionKey);
    if (!caller || caller.entry.status !== 'running')
      throw Error('Unknown or inactive ACP caller');
    const callerId = caller.entry.sessionId;
    if (route === '/context-observed') {
      const fromEntry = await isEntryToolCall(caller, 'get_context');
      if (fromEntry) observed.add(callerId);
      record('acp.context_observed', {
        sessionId: callerId,
        ...(fromEntry ? {} : { delegated: true }),
      });
      return {
        toolCallsUsed: calls.size,
        ...evidence.testBudget(),
        currentSession: {
          sessionId: callerId,
          role: caller.entry.role,
          name: caller.entry.name,
        },
      };
    }
    if (route === '/review-evidence') return evidence.reviewEvidence(body);
    if (route === '/submit-review') {
      const fromEntry = await isEntryToolCall(caller, 'submit_evidence_review');
      if (!fromEntry)
        throw Error(
          'Only the entry session can submit_evidence_review; return findings to the entry session',
        );
      return evidence.submitReview(caller, body.items);
    }
    if (route === '/run-selected-test') {
      const fromEntry = await isEntryToolCall(
        caller,
        'run_tests',
        (input) => input?.planId === body.args?.planId,
      );
      return evidence.runSelectedTest(caller, body.args, signal, fromEntry);
    }
    if (route === '/inspect-review-reference') {
      const fromEntry = await isEntryToolCall(
        caller,
        'inspect_reference',
        (input) =>
          input?.kind === body.args?.kind && input?.file === body.args?.file,
      );
      return evidence.readReviewReference(caller, body.args, fromEntry);
    }
    if (route === '/tool-record') {
      if (body.name !== 'run_check')
        throw Error('Only local check receipts use this route');
      return evidence.recordReceipt(callerId, body);
    }
    throw Error('Unknown RCA control route');
  }

  return {
    dispatch,
    hasObservedContext: (sessionId) => observed.has(sessionId),
  };
}

module.exports = { listenControl, createControlDispatcher };
