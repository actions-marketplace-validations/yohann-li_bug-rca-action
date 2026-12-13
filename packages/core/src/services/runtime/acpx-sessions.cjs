const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomBytes, randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { iso, RunFailure } = require('./acpx-session-shared.cjs');
const { readTask, provider, resolveRuntime } = require('./acpx-session-config.cjs');
const { createReplayEvents } = require('./acpx-replay-events.cjs');
const { prepareAnalysis } = require('./acpx-session-context.cjs');
const { reportSource } = require('./acpx-session-report.cjs');
const { createEvidenceReview } = require('./acpx-session-evidence.cjs');
const {
  toolName,
  toolInput,
  createToolEvents,
} = require('./acpx-session-tools.cjs');
const { agent, createSessionTurns } = require('./acpx-session-turns.cjs');
const {
  listenControl,
  createControlDispatcher,
} = require('./acpx-control-server.cjs');

const maxTimer = 2_147_483_647;

async function runAcpxSessions(dir, request, diagnostic, deps = {}) {
  const task = readTask(dir, request);
  const screenshot = task.mode === 'screenshot';
  const { archiveScope } = task;
  const env = deps.env ?? process.env;
  const runtimeModulesDir = deps.runtimeModulesDir ?? request.runtimeModulesDir;
  const config =
    deps.agentConfig ??
    provider(env, dir, diagnostic, deps.adapter, task.claudeEffort,
      !screenshot && !!task.executionPolicy?.policy?.testSelection, runtimeModulesDir);
  if (archiveScope)
    diagnostic.record({
      event: 'archive.scope',
      data: { ...archiveScope, invocationId: task.invocationId },
    });
  const workspace =
    deps.workspace ?? request.workspace ?? env.BUG_RCA_TEST_WORKSPACE ?? '/workspace';
  const tree = deps.processTree ?? require('./sandbox-process-tree.cjs');
  const emit = (data) =>
    fs.appendFileSync(
      path.join(dir, 'events.jsonl'),
      JSON.stringify(data) + '\n',
      { mode: 0o600 },
    );
  let executionEvidence;
  const replay = !screenshot && task.captureReplay === true
    ? createReplayEvents(emit, (name, input) =>
        executionEvidence?.nativeCollaborationProvider(name, input),
      )
    : undefined;
  const record = (event, data) => {
    diagnostic.record({ event, data });
    replay?.(event, data);
  };
  const controller = new AbortController();
  const rejectRun = (reason, message) =>
    controller.abort(new RunFailure(reason, message));
  const check = () => {
    if (controller.signal.aborted) throw controller.signal.reason;
    if (fs.existsSync(dir + '.cancel'))
      rejectRun('cancelled', 'ACP invocation cancelled');
    if (Date.now() >= task.deadline)
      rejectRun('global_timeout', 'ACP invocation deadline exceeded');
    if (controller.signal.aborted) throw controller.signal.reason;
  };
  const cancelSignal = () => rejectRun('cancelled', 'ACP invocation cancelled');
  const tick = setInterval(() => {
    try {
      check();
    } catch {}
  }, 25);
  process.on('SIGTERM', cancelSignal);
  process.on('SIGINT', cancelSignal);
  let runtime, control, analysis, result, failure;
  let closing = false;
  const manifest = {
    analysisId: task.analysisId,
    invocationId: task.invocationId,
    entrySessionId: null,
    sessions: [],
  };
  const archiveManifest = () =>
    record('sessions.manifest', structuredClone(manifest));
  const sessions = new Map();
  let evidence;
  const remaining = () =>
    Math.max(1, Math.min(maxTimer, task.deadline - Date.now()));
  const turnOptions = {
    getRuntime: () => runtime,
    task,
    config,
    sessions,
    manifest,
    signal: controller.signal,
    check,
    remaining,
    record,
    archiveManifest,
  };

  try {
    check();
    const acpx =
      deps.acpx ??
      (await import(
        pathToFileURL(resolveRuntime(runtimeModulesDir)).href
      ));
    const common = {
      cwd: workspace,
      sessionStore: acpx.createFileSessionStore({
        stateDir: path.join(dir, 'acpx'),
      }),
      agentRegistry: acpx.createAgentRegistry({
        overrides: { [agent]: config.adapter },
      }),
      agentProcessEnv: {
        ...config.agentProcessEnv,
        BUG_RCA_INVOCATION_ID: task.invocationId,
      },
      agentProcessEnvAllow: [],
      nonInteractivePermissions: 'deny',
      timeoutMs: remaining(),
      processLifecycle: {
        onBeforeSpawn: check,
        onSpawned: (data) => {
          tree.recordOwned?.(dir, data.pid);
          record('acp.process_spawn', data);
          check();
        },
        onExit: (data) => {
          tree.recordExit?.(data.pid);
          record('acp.process_exit', data);
        },
      },
    };
    if (screenshot) {
      runtime = acpx.createAcpRuntime({
        ...common,
        mcpServers: [],
        permissionMode: 'deny-all',
        fs: false,
        terminal: false,
      });
      const { ensure, turnOutput } = createSessionTurns(turnOptions);
      const { handle, sessionId } = await ensure(
        'screenshot-' + task.invocationId,
        'oneshot',
      );
      const turnId = randomUUID();
      record('acp.turn_started', { sessionId, turnId, prompt: task.prompt });
      const output = await turnOutput(
        handle,
        sessionId,
        turnId,
        task.prompt,
        task.attachments,
        (event) => {
          if (event.type === 'tool_call' || event.type === 'tool_call_update') {
            rejectRun(
              'screenshot_tool_call',
              'Screenshot description attempted a tool call',
            );
            check();
          }
        },
        async () => {
          rejectRun(
            'screenshot_tool_call',
            'Screenshot description attempted a tool call',
          );
          return { outcome: 'reject_once' };
        },
      );
      if (!output.trim())
        throw new RunFailure(
          'final_report_invalid',
          'Empty screenshot description',
        );
      record('acp.turn_finished', { sessionId, turnId, status: 'idle' });
      result = {
        type: 'screenshot.result',
        sessionId,
        text: output,
        toolCalls: 0,
      };
    } else {
      analysis = prepareAnalysis(
        dir,
        workspace,
        task,
        diagnostic,
        config.inlineTaskGuidance,
        config.subscription,
      );
      executionEvidence = require('./execution-evidence.cjs');
      const evidenceReference = require('./evidence-reference.cjs');
      evidence = createEvidenceReview({
        analysis,
        task,
        directory: dir,
        executionEvidence,
        evidenceReference,
        record,
        env,
      });
      const { calls, applyTool, saveProfileReads, scopedPermission } =
        createToolEvents({
          analysis,
          config,
          dir,
          task,
          executionEvidence,
          sessions,
          signal: controller.signal,
          check,
          rejectRun,
          record,
        });
      const { begin, start } = createSessionTurns({
        ...turnOptions,
        context: analysis.context,
        workspace,
        applyTool,
      });
      const dispatcher = createControlDispatcher({
        sessions,
        evidence,
        calls,
        signal: controller.signal,
        check,
        isClosing: () => closing,
        record,
      });
      saveProfileReads();
      const token = randomBytes(32).toString('hex');
      diagnostic.addSecret?.(token);
      control = await listenControl(token, dispatcher.dispatch);
      const scoped = !!analysis.context.executionPolicy.policy.testSelection;
      if (scoped && config.useDefault && config.agent === 'claude') {
        const executable = path.join(dir, 'scoped-claude.sh');
        const claude = config.agentProcessEnv.CLAUDE_CODE_EXECUTABLE;
        fs.writeFileSync(
          executable,
          "#!/bin/sh\nexec '" + claude.replaceAll("'", "'\\''") + "' --disallowedTools Bash \"$@\"\n",
          { flag: 'wx', mode: 0o500 },
        );
        common.agentProcessEnv.CLAUDE_CODE_EXECUTABLE = executable;
      }
      runtime = acpx.createAcpRuntime({
        ...common,
        permissionMode: scoped ? 'approve-reads' : 'approve-all',
        ...(config.subscription ? { fs: false, terminal: false } : {}),
        ...(scoped
          ? {
              fs: false,
              terminal: false,
              onPermissionRequest: scopedPermission,
            }
          : {}),
        mcpServers: ({ sessionKey }) => [
          {
            name: 'rca_context',
            command: process.execPath,
            args: [
              path.join(__dirname, 'acpx-session-control.cjs'),
              '--directory',
              dir,
              '--session-key',
              sessionKey,
            ],
            env: [
              { name: 'BUG_RCA_CONTROL_URL', value: control.url },
              { name: 'BUG_RCA_CONTROL_TOKEN', value: token },
              { name: 'BUG_RCA_SESSION_KEY', value: sessionKey },
            ],
          },
          ...(analysis.frontend
            ? [
                {
                  name: 'playwright',
                  command: process.execPath,
                  args: [analysis.frontend[0], 'serve', analysis.frontend[1]],
                  env: [],
                },
              ]
            : []),
        ],
      });
      // Keep the original task in the private diagnostic journal.
      diagnostic.record({ event: 'cli.input', input: { prompt: task.prompt } });
      const entry = await begin({
        sessionKey: 'entry-' + task.analysisId,
        name: 'rca-' + task.analysisId,
      });
      emit({
        type: 'sessions.started',
        runtime: 'acpx',
        sessionId: entry.entry.sessionId,
      });
      const entryError = await start(entry, task.prompt);
      check();
      if (entryError) throw entryError;
      if (!dispatcher.hasObservedContext(entry.entry.sessionId))
        throw new RunFailure(
          'final_report_invalid',
          'Entry returned before reading the rca_context get_context tool',
        );
      executionEvidence.auditAcpxScope({
        context: analysis.context,
        directory: dir,
        calls: [...calls.values()],
      });
      const browser = [...calls.values()].filter((call) =>
        call.name?.startsWith('mcp__playwright__'),
      );
      result = {
        type: 'sessions.result',
        runtime: 'acpx',
        sessionManifest: manifest,
        reportSource,
        termination: 'invocation_group_stopped',
        resourcesAudited: true,
        toolCalls: calls.size,
        browserVerification: {
          attempted: browser.length,
          failed: browser.filter((call) =>
            ['failed', 'cancelled'].includes(call.status),
          ).length,
          pending: browser.filter(
            (call) =>
              !['completed', 'failed', 'cancelled'].includes(call.status),
          ).length,
        },
      };
    }
  } catch (error) {
    failure = error;
  } finally {
    closing = true;
    clearInterval(tick);
    const cleanup = async (operation) => {
      try {
        await operation();
      } catch (error) {
        record('sessions.cleanup_error', {
          message: error?.message ? String(error.message) : String(error),
        });
        failure ??= error;
      }
    };
    await cleanup(() => tree.captureOwned?.(dir));
    // Browser MCP processes must still be alive when capture receives the stop marker.
    if (analysis?.frontend)
      await cleanup(async () => {
        try {
          await promisify(execFile)(
            process.execPath,
            [analysis.frontend[0], 'stop', analysis.frontend[1]],
            { timeout: 16000 },
          );
        } catch (error) {
          record('frontend.capture_stop', {
            partial: true,
            code: error.code ?? null,
          });
          if (error.code !== 2) throw Error('Unable to stop frontend capture');
        }
      });
    if (failure) controller.abort(failure);
    if (runtime) await cleanup(() => runtime.shutdown());
    // Join the host's journal consumers after acpx settles its own turns.
    await cleanup(() =>
      Promise.all([...sessions.values()].map(({ pending }) => pending)),
    );
    if (control)
      await cleanup(
        () =>
          new Promise((resolve, reject) => {
            control.server.close((error) =>
              error ? reject(error) : resolve(),
            );
            control.server.closeAllConnections();
          }),
      );
    await cleanup(() => tree.reapOwned(tree.freezeOwned(dir)));
    process.removeListener('SIGTERM', cancelSignal);
    process.removeListener('SIGINT', cancelSignal);
  }
  if (!failure) {
    try {
      check();
      if (result?.type === 'sessions.result')
        evidence.deliver(sessions.values(), result, check);
    } catch (error) {
      failure = error;
    }
  }
  if (failure) {
    const reason = failure.reason ?? 'acpx_execution_failed';
    record('sessions.failure', { reason, message: failure.message });
    emit({
      type: screenshot ? 'screenshot.failure' : 'sessions.failure',
      reason,
    });
    return reason === 'global_timeout' ? 124 : reason === 'cancelled' ? 143 : 1;
  }
  if (result.type === 'sessions.result') result.finishedAt = iso();
  emit(result);
  return 0;
}

module.exports = { runAcpxSessions, toolName, toolInput };
