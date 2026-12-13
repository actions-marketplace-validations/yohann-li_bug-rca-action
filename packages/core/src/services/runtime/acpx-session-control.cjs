const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const string = { type: 'string' };
const requiredObject = (properties) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
});
const outcome = { type: ['boolean', 'number', 'string', 'null'], maxLength: 160 };
const operations = {
  get_context: {
    route: 'context-observed',
    readOnly: true,
    description:
      'Read this before investigating. Returns your current session identity, shared Bug materials, taskGuidance, executionPolicy, pinned sourceRoots, version-bound projectProfiles, the evidenceDirectory and execution.recordInventory, and the remaining time, tool, and test execution budgets.',
  },
};

const reviewOperations = {
  get_review_evidence: {
    route: 'review-evidence',
    readOnly: true,
    properties: { offset: { type: 'integer', minimum: 0 } },
    description: 'List verified artifact references and execution receipts. Selectable same-metric comparisons come from array rows and named sibling objects. A receipt includes assertionMismatch when its structured expected and actual differ. Cite receipts by artifactRef (receipt ID) and recordSha256, and artifacts by file and sha256. Pass nextOffset as offset to read the next page until nextOffset is null.',
  },
  submit_evidence_review: {
    route: 'submit-review',
    required: ['items'],
    properties: {
      items: {
        type: 'array', minItems: 1, maxItems: 12,
        items: requiredObject({
          id: { ...string, maxLength: 64 },
          observation: { ...string, maxLength: 600 },
          classification: { enum: ['defect', 'expected', 'change', 'new_request', 'improvement', 'pending'] },
          basis: { ...string, maxLength: 600 },
          references: {
            type: 'array', maxItems: 8,
            items: { oneOf: [
              requiredObject({ kind: { const: 'receipt' }, artifactRef: string, recordSha256: string }),
              requiredObject({ kind: { const: 'artifact' }, file: string, sha256: string }),
              requiredObject({ kind: { const: 'source' }, repoKey: string, baseSha: string, file: string, sha256: string }),
            ] },
          },
          causality: { oneOf: [
            requiredObject({ status: { enum: ['pending', 'not_applicable'] } }),
            requiredObject({
              status: { const: 'compared' },
              cause: { ...string, maxLength: 160 },
              alternative: { ...string, maxLength: 160 },
              comparisonId: { ...string, pattern: '^cmp-[a-f0-9]{20}$', description: 'Copy the comparisonId from get_review_evidence. The host binds it to the original receipt or artifact and cites it.' },
              predictions: {
                type: 'array', minItems: 2, maxItems: 2,
                description: 'Supply one row for each of the two comparison samples in get_review_evidence order. For each row, keep the sample conditions fixed, explain the mechanism under each hypothesis before entering its metric value, and recheck all predictions after correcting a submission.',
                items: requiredObject({
                  causeMechanism: { ...string, maxLength: 200, description: 'Brief fixed-version mechanism for this sample under cause that leads to expected.' },
                  expected: { ...outcome, description: 'Value of this sample\'s metric if cause is true. Compare this prediction with the observed value.' },
                  alternativeMechanism: { ...string, maxLength: 200, description: 'Brief fixed-version mechanism for this sample under alternative that leads to alternativeExpected.' },
                  alternativeExpected: { ...outcome, description: 'Value of the same metric under the same sample conditions if alternative is true. For a boolean metric, enter whether the metric would be true under that cause.' },
                }),
              },
            }),
          ], description: 'Use pending if the cause is unresolved, with a causal question in pending, or not_applicable if causality is outside the item. For compared, select a comparisonId from a receipt or artifact. At least one sample must have different predictions for the two causes. Explain in basis how each mechanism predicts the values and which sample distinguishes them.' },
          pending: {
            type: 'array', maxItems: 4,
            items: requiredObject({
              question: { ...string, maxLength: 160 },
              neededEvidence: { ...string, maxLength: 160 },
              status: { enum: ['available', 'blocked'] },
              reason: { ...string, maxLength: 160 },
            }),
          },
        }),
      },
    },
    description: 'Submit itemized observations, classifications, bases, evidence citations, causal comparisons, and pending questions. Cite verified references from get_review_evidence or hashes from inspect_reference. Use comparisonId and ordered predictions for a compared cause, pending with the needed evidence and conditions for an unresolved cause, or not_applicable when the item makes no causal claim. A pending classification requires a pending question. Other classifications require evidence. Rejected submissions return gaps with path and code, and when applicable concrete counterexamples, detail, reference, or expectedSha256 and claimedSha256. Reconcile each discrepancy against the evidence and resubmit. The host assembles the formal report from accepted items.',
  },
};

function runAcpxSessionControl(binding, io = process) {
  const { directory, sessionKey, url, token } = binding;
  if (
    !path.isAbsolute(directory ?? '') ||
    !/^entry-[a-f0-9-]{36}$/i.test(sessionKey ?? '') ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url ?? '') ||
    !/^[a-f0-9]{64}$/.test(token ?? '')
  )
    throw Error(
      'Invalid ACP control binding; use the sandbox session configuration',
    );
  const file = path.join(directory, 'analysis-context.json');
  const modules = ['evidence-reference.cjs', 'execution-evidence.cjs'].map(
    (name) => require(path.join(__dirname, name)),
  );
  const read = () => {
    const stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size > 2097152
    )
      throw Error('Unsafe analysis context');
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
    );
    try {
      const opened = fs.fstatSync(fd);
      if (
        opened.ino !== stat.ino ||
        opened.dev !== stat.dev ||
        opened.nlink !== 1 ||
        opened.size !== stat.size
      )
        throw Error('Analysis context changed during read');
      const data = fs.readFileSync(fd);
      if (data.length !== stat.size)
        throw Error('Analysis context changed during read');
      return data;
    } finally {
      fs.closeSync(fd);
    }
  };
  const original = read();
  const context = JSON.parse(original);
  const sessionOperations = { ...operations, ...reviewOperations };
  const policy = context.executionPolicy;
  if (!modules[1].isExecutionPolicySnapshot(policy))
    throw Error('Missing or invalid execution policy snapshot');
  function check() {
    if (
      !Number.isSafeInteger(context.deadline) ||
      Date.now() >= context.deadline ||
      fs.existsSync(directory + '.cancel')
    )
      throw Error('Analysis expired or cancelled');
    if (!original.equals(read()))
      throw Error(
        'Analysis binding changed after MCP startup; start a new analysis',
      );
  }
  async function post(route, args) {
    check();
    const response = await fetch(url + '/' + route, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...args, callerSessionKey: sessionKey }),
      redirect: 'error',
      signal: AbortSignal.timeout(
        Math.max(1, Math.min(2147483647, context.deadline - Date.now())),
      ),
    });
    const value = await response.json();
    if (!response.ok)
      throw Error(value.error || 'ACP controller rejected this operation');
    return value;
  }
  const maxCheckMs = policy.policy.maxCheckMs;
  if (!Number.isSafeInteger(maxCheckMs) || maxCheckMs < 1 || maxCheckMs > 600000)
    throw Error('Invalid execution policy maxCheckMs');
  const tools = Object.entries(sessionOperations)
    .map(([name, operation]) => ({
      name,
      description: operation.description,
      inputSchema: {
        type: 'object',
        properties: operation.properties ?? {},
        required: operation.required ?? [],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: operation.readOnly === true },
    }))
    .concat(
      modules.flatMap((module) => module.tools).map((tool) => {
        if (tool.name === 'run_tests')
          return { ...tool, description: tool.description + ' Execution shares the budget in get_context.' };
        if (tool.name !== 'run_check') return tool;
        const { inputSchema } = tool;
        return {
          ...tool,
          inputSchema: {
            ...inputSchema,
            properties: {
              ...inputSchema.properties,
              timeoutMs: {
                ...inputSchema.properties.timeoutMs,
                maximum: maxCheckMs,
                description: 'Timeout in milliseconds. Maximum for this analysis.',
              },
            },
          },
        };
      }),
    );
  const budget = () => ({
    observedAt: Date.now(),
    deadlineAt: new Date(context.deadline).toISOString(),
    remainingMs: Math.max(0, context.deadline - Date.now()),
  });
  async function getContext() {
    const {
      toolCallsUsed,
      currentSession,
      remainingTestExecutions,
    } = await post(operations.get_context.route, {});
    let frontendObservability = context.frontendObservability;
    if (frontendObservability?.configured) {
      const observer = require(
        path.join(__dirname, 'frontend-observability.cjs'),
      );
      const captures = observer.readCaptures(frontendObservability.directory);
      frontendObservability = {
        ...frontendObservability,
        captures,
        state: !captures.length
          ? 'not_started'
          : captures.some((capture) =>
                ['starting', 'recording', 'stopping'].includes(capture.state),
              )
            ? 'recording'
            : captures.every((capture) => capture.captureFinalized)
              ? 'finalized'
              : 'partial',
      };
    }
    return {
      ...context,
      currentSession,
      execution: {
        ...budget(),
        frontendObservability,
        recordInventory: modules[1].recordInventory(context),
        toolCallsUsed,
        ...(remainingTestExecutions === undefined ? {} : { remainingTestExecutions }),
        remainingToolCalls: Math.max(
          0,
          context.resourceLimits.maxToolCalls - toolCallsUsed,
        ),
        informationCollection: {
          focus:
            'Verify whether console logs, uncaught exceptions, frontend traces, network requests and responses, DOM state, and screenshots are complete and correlatable.',
          checks: [
            'Compare browser behavior and network timing by failure window, timezone, environment, and deployment version, recording incomplete requests, truncation, or capture failures.',
            'Correlate evidence using page, action timeline, browser request IDs, business identifiers, and correlation IDs returned by the service.',
            'Preserve raw records and filenames, and note any missing evidence.',
          ],
          boundaries:
            'Record browser-visible interface evidence. Backend source code, internal logs, and distributed traces are not connected.',
        },
        guidance: [
          'The budget applies globally across the investigation. Preserve raw evidence in the run archive.',
          ...(policy.policy.testSelection?.plans.length === 0
            ? ['This invocation has no approved execution plan. Cite the existing evidence and record the blocked check.']
            : []),
          'In recorded mode, the unverifiedConstraints in execution receipts remain operator instructions without verified enforcement.',
        ].join(' '),
      },
    };
  }
  async function call(name, args) {
    check();
    if (Object.hasOwn(sessionOperations, name)) {
      const operation = sessionOperations[name];
      if (
        !args ||
        typeof args !== 'object' ||
        Array.isArray(args) ||
        Object.keys(args).some(
          (key) => !Object.hasOwn(operation.properties ?? {}, key),
        ) ||
        operation.required?.some((key) => !Object.hasOwn(args, key))
      )
        throw Error('Invalid arguments for ' + name);
      return name === 'get_context'
        ? getContext()
        : post(operation.route, args);
    }
    const module = modules.find((module) =>
      module.tools.some((tool) => tool.name === name),
    );
    if (!module) throw Error('Unknown RCA tool; use tools/list');
    if (name === 'inspect_reference') {
      return { ...await post('inspect-review-reference', { args }), executionBudget: budget() };
    }
    if (name === 'run_tests')
      return { ...await post('run-selected-test', { args }), executionBudget: budget() };
    const value = await module.handle({ directory, context, name, args });
    if (name === 'run_check') {
      const { artifactRef, recordPath, recordSha256 } = value;
      await post('tool-record', {
        name,
        args,
        receipt: { artifactRef, recordPath, recordSha256 },
      });
    }
    return { ...value, executionBudget: budget() };
  }
  const send = (message) =>
    io.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  async function onLine(line) {
    let request;
    try {
      if (Buffer.byteLength(line) > 1048576)
        throw Error('MCP request too large');
      request = JSON.parse(line);
      if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string')
        throw Error('Invalid MCP request');
      if (request.id === undefined) return;
      let result;
      if (request.method === 'initialize')
        result = {
          protocolVersion: request.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'rca-context', version: '1' },
        };
      else if (request.method === 'ping') result = {};
      else if (request.method === 'tools/list') result = { tools };
      else if (request.method === 'tools/call') {
        try {
          const value = await call(
            request.params?.name,
            request.params?.arguments ?? {},
          );
          result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
        } catch (error) {
          result = {
            isError: true,
            content: [
              { type: 'text', text: String(error.message).slice(0, 2000) },
            ],
          };
        }
      } else {
        send({
          id: request.id,
          error: { code: -32601, message: 'Method not found' },
        });
        return;
      }
      send({ id: request.id, result });
    } catch (error) {
      send({
        id: request?.id ?? null,
        error: { code: -32600, message: error.message },
      });
    }
  }
  const lines = readline.createInterface({ input: io.stdin });
  let lineBytes = 0;
  io.stdin.on('data', (chunk) => {
    const end = chunk.lastIndexOf(10);
    lineBytes = end < 0 ? lineBytes + chunk.length : chunk.length - end - 1;
    if (lineBytes > 1048576) {
      lines.close();
      io.stdin.destroy();
    }
  });
  lines.on('line', (line) => void onLine(line));
  return lines;
}

module.exports = { runAcpxSessionControl };
if (require.main === module) {
  try {
    const { values } = require('node:util').parseArgs({
      options: {
        directory: { type: 'string' },
        'session-key': { type: 'string' },
      },
    });
    if (
      values['session-key'] &&
      process.env.BUG_RCA_SESSION_KEY &&
      values['session-key'] !== process.env.BUG_RCA_SESSION_KEY
    )
      throw Error('Mismatched ACP session binding');
    runAcpxSessionControl({
      directory: values.directory,
      sessionKey: values['session-key'] ?? process.env.BUG_RCA_SESSION_KEY,
      url: process.env.BUG_RCA_CONTROL_URL,
      token: process.env.BUG_RCA_CONTROL_TOKEN,
    });
  } catch (error) {
    process.stderr.write(String(error.message) + '\n');
    process.exitCode = 1;
  }
}
