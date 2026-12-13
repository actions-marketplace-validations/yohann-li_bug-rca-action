// Public Playwright APIs and the official MCP server own browser operations.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const validId = (value) =>
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value || '');
const transientRenameErrors = new Set(['EPERM', 'EBUSY', 'EACCES']);
const wait = (milliseconds) =>
  Atomics.wait(
    new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    0,
    0,
    milliseconds,
  );
function writeJson(file, value, deps = {}) {
  const fileSystem = deps.fs ?? fs;
  const sleep = deps.wait ?? wait;
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fileSystem.writeFileSync(temporary, JSON.stringify(value, null, 2), {
      flag: 'wx',
      mode: 0o600,
    });
    for (let attempt = 0; ; attempt++) {
      try {
        fileSystem.renameSync(temporary, file);
        return;
      } catch (error) {
        if (!transientRenameErrors.has(error?.code) || attempt + 1 >= 8)
          throw error;
        sleep(Math.min(10 * 2 ** attempt, 80));
      }
    }
  } catch (error) {
    try {
      fileSystem.rmSync(temporary, { force: true });
    } catch {}
    throw error;
  }
}
function validateOptions(options) {
  if (
    !validId(options.analysisId) ||
    !validId(options.invocationId) ||
    !Number.isSafeInteger(options.deadline) ||
    typeof options.directory !== 'string' ||
    !path.isAbsolute(options.directory) ||
    typeof options.controlDirectory !== 'string' ||
    !path.isAbsolute(options.controlDirectory)
  )
    throw Error('Invalid frontend observation configuration');
}
function readCaptures(directory) {
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^browser-[a-f0-9-]{36}$/.test(e.name))
    .map((e) => {
      const file = path.join(directory, e.name, 'manifest.json');
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32768)
          throw Error();
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (
          !manifest ||
          Array.isArray(manifest) ||
          manifest.collectorId !== e.name ||
          typeof manifest.state !== 'string' ||
          typeof manifest.captureFinalized !== 'boolean'
        )
          throw Error('Invalid capture manifest');
        return manifest;
      } catch {
        return {
          collectorId: e.name,
          state: 'unreadable',
          captureFinalized: false,
        };
      }
    });
}
async function observeContext(context, options, collectorId) {
  const directory = path.join(options.directory, collectorId);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const manifest = {
    version: 1,
    analysisId: options.analysisId,
    invocationId: options.invocationId,
    collectorId,
    pid: process.pid,
    parentPid: process.ppid,
    scope: 'frontend-browser',
    backendInternal: 'not_connected',
    distributedTrace: 'not_connected',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    state: 'recording',
    captureFinalized: false,
    trace: { path: 'trace.zip', saved: false },
    har: { path: 'network.har', saved: false },
    events: {
      path: 'events.jsonl',
      bytes: 0,
      limitBytes: 4 * 1024 * 1024,
      truncated: false,
    },
    requests: 0,
    finishedRequests: 0,
    failedRequests: 0,
    pendingRequests: 0,
  };
  const manifestFile = path.join(directory, 'manifest.json');
  const eventsFile = path.join(directory, manifest.events.path);
  const pending = new Set(),
    identities = new WeakMap(),
    pages = new WeakMap();
  let closed,
    stopping = false,
    observationError = false;
  const persist = () => writeJson(manifestFile, manifest);
  const pageId = (page) => {
    if (!page) return null;
    if (!pages.has(page)) pages.set(page, crypto.randomUUID());
    return pages.get(page);
  };
  const record = (event, data = {}) => {
    try {
      if (manifest.events.truncated) return;
      const row =
        JSON.stringify({
          observedAt: new Date().toISOString(),
          collectorId,
          event,
          ...data,
        }) + '\n';
      const bytes = Buffer.byteLength(row);
      if (manifest.events.bytes + bytes > manifest.events.limitBytes) {
        manifest.events.truncated = true;
        fs.appendFileSync(
          eventsFile,
          JSON.stringify({
            event: 'capture.truncated',
            reason: 'event_byte_limit',
          }) + '\n',
          { mode: 0o600 },
        );
        persist();
        return;
      }
      fs.appendFileSync(eventsFile, row, { mode: 0o600 });
      manifest.events.bytes += bytes;
    } catch {
      observationError = true;
    }
  };
  const pageForRequest = (request) => {
    try {
      return request.frame().page();
    } catch {
      return null;
    }
  };
  const requestId = (request) => {
    if (!identities.has(request)) identities.set(request, crypto.randomUUID());
    return identities.get(request);
  };
  const listen = (emitter, event, listener) =>
    emitter.on(event, (...args) => {
      try {
        listener(...args);
      } catch {
        observationError = true;
      }
    });
  const attach = (page) => {
    const id = pageId(page);
    record('page.open', { pageId: id, url: page.url() });
    listen(page, 'console', (message) =>
      record('console', {
        pageId: id,
        level: message.type(),
        text: message.text(),
        location: message.location(),
      }),
    );
    listen(page, 'pageerror', (error) =>
      record('exception', {
        pageId: id,
        name: error.name,
        message: error.message,
        stack: error.stack,
      }),
    );
    listen(page, 'crash', () => {
      observationError = true;
      record('page.crash', { pageId: id });
      persist();
    });
    listen(page, 'framenavigated', (frame) => {
      if (frame === page.mainFrame())
        record('page.navigate', { pageId: id, url: page.url() });
    });
    listen(page, 'close', () => record('page.close', { pageId: id }));
  };
  context.on('page', attach);
  for (const page of context.pages()) attach(page);
  listen(context, 'request', (request) => {
    pending.add(request);
    manifest.requests++;
    manifest.pendingRequests = pending.size;
    const previous = request.redirectedFrom();
    record('request', {
      browserRequestId: requestId(request),
      redirectedFrom: previous ? requestId(previous) : null,
      pageId: pageId(pageForRequest(request)),
      method: request.method(),
      url: request.url(),
      resourceType: request.resourceType(),
    });
    persist();
  });
  listen(context, 'response', (response) => {
    const headers = response.headers();
    const correlation = {};
    for (const name of [
      'traceparent',
      'x-request-id',
      'x-correlation-id',
      'x-trace-id',
      'x-sw-trace-id',
    ])
      if (headers[name]) correlation[name] = headers[name];
    record('response', {
      browserRequestId: requestId(response.request()),
      status: response.status(),
      correlation,
    });
  });
  const endRequest = (request, failed) => {
    pending.delete(request);
    manifest.pendingRequests = pending.size;
    if (failed) manifest.failedRequests++;
    else manifest.finishedRequests++;
    record(failed ? 'request.failed' : 'request.finished', {
      browserRequestId: requestId(request),
      failure: request.failure(),
      timing: request.timing(),
    });
    persist();
  };
  listen(context, 'requestfinished', (request) => endRequest(request, false));
  listen(context, 'requestfailed', (request) => endRequest(request, true));
  context.once('close', () => {
    if (!stopping) {
      manifest.state = 'interrupted';
      manifest.finishedAt = new Date().toISOString();
      manifest.reason = 'context_closed_before_capture_flush';
      record('capture.interrupted');
      persist();
    }
  });
  persist();
  try {
    await context.tracing.start({
      name: collectorId,
      screenshots: true,
      snapshots: true,
      sources: false,
      live: true,
    });
  } catch (error) {
    manifest.state = 'failed';
    manifest.reason = 'trace_start_failed';
    persist();
    throw error;
  }
  record('capture.started', { scope: manifest.scope });
  const originalClose = context.close.bind(context);
  context.close = (...args) => {
    if (closed) return closed;
    stopping = true;
    closed = (async () => {
      manifest.state = 'stopping';
      persist();
      const pendingAtStop = pending.size;
      try {
        await context.tracing.stop({
          path: path.join(directory, manifest.trace.path),
        });
        manifest.trace.saved =
          fs.statSync(path.join(directory, manifest.trace.path)).size > 0;
      } catch {
        observationError = true;
        manifest.reason = 'trace_flush_failed';
      }
      try {
        await originalClose(...args);
      } catch {
        observationError = true;
        manifest.reason = 'browser_close_failed';
      }
      try {
        manifest.har.saved =
          fs.statSync(path.join(directory, manifest.har.path)).size > 0;
      } catch {
        observationError = true;
      }
      manifest.pendingRequestsAtStop = pendingAtStop;
      manifest.captureFinalized =
        manifest.trace.saved &&
        manifest.har.saved &&
        !manifest.events.truncated &&
        !observationError &&
        pendingAtStop === 0;
      manifest.state = manifest.captureFinalized ? 'closed' : 'partial';
      manifest.finishedAt = new Date().toISOString();
      record('capture.stopped', {
        captureFinalized: manifest.captureFinalized,
        pendingRequestsAtStop: pendingAtStop,
      });
      persist();
    })();
    return closed;
  };
  return { manifest, close: () => context.close() };
}
async function stopCaptures(options, waitMs = 15000) {
  validateOptions(options);
  fs.mkdirSync(options.controlDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(options.controlDirectory, 'frontend.stop'),
    'stop\n',
    { mode: 0o600 },
  );
  const deadline = Date.now() + waitMs;
  let captures;
  do {
    captures = readCaptures(options.directory);
    if (
      captures.every(
        (c) => !['starting', 'recording', 'stopping'].includes(c.state),
      )
    )
      break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  const summary = {
    scope: 'frontend-browser',
    analysisId: options.analysisId,
    invocationId: options.invocationId,
    captures,
    state: !captures.length
      ? 'not_started'
      : captures.every((c) => c.captureFinalized)
        ? 'finalized'
        : 'partial',
    backendInternal: 'not_connected',
    distributedTrace: 'not_connected',
    observedAt: new Date().toISOString(),
  };
  fs.mkdirSync(options.directory, { recursive: true });
  writeJson(path.join(options.directory, 'status.json'), summary);
  return summary;
}
async function runFrontendMcp(options, dependencies) {
  validateOptions(options);
  const { createConnection, chromium, StdioServerTransport } = dependencies;
  const config = JSON.parse(fs.readFileSync(options.playwrightConfig, 'utf8'));
  const browsers = new Set();
  let server, shuttingDown, resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });
  const shutdown = () => {
    if (shuttingDown) return shuttingDown;
    shuttingDown = Promise.resolve().then(async () => {
      for (const browser of browsers) {
        for (const context of browser.contexts())
          await context.close().catch(() => {});
        await browser.close().catch(() => {});
      }
      await server?.close().catch(() => {});
      resolveDone();
    });
    return shuttingDown;
  };
  const contextGetter = async () => {
    if (
      shuttingDown ||
      Date.now() >= options.deadline ||
      fs.existsSync(path.join(options.controlDirectory, 'frontend.stop'))
    )
      throw Error('Frontend capture has stopped for this analysis');
    const collectorId = 'browser-' + crypto.randomUUID();
    const directory = path.join(options.directory, collectorId);
    fs.mkdirSync(path.join(directory, 'live'), {
      recursive: true,
      mode: 0o700,
    });
    writeJson(path.join(directory, 'manifest.json'), {
      collectorId,
      analysisId: options.analysisId,
      invocationId: options.invocationId,
      state: 'starting',
      captureFinalized: false,
      startedAt: new Date().toISOString(),
      scope: 'frontend-browser',
    });
    let browser;
    try {
      browser = await chromium.launch({
        ...config.browser?.launchOptions,
        tracesDir: path.join(directory, 'live'),
      });
    } catch (error) {
      writeJson(path.join(directory, 'manifest.json'), {
        collectorId,
        analysisId: options.analysisId,
        invocationId: options.invocationId,
        state: 'failed',
        reason: 'browser_launch_failed',
        captureFinalized: false,
        scope: 'frontend-browser',
      });
      throw error;
    }
    browsers.add(browser);
    browser.once('disconnected', () => browsers.delete(browser));
    try {
      if (shuttingDown || Date.now() >= options.deadline)
        throw Error('Frontend capture cancelled during browser launch');
      const context = await browser.newContext({
        ...config.browser?.contextOptions,
        recordHar: {
          path: path.join(directory, 'network.har'),
          mode: 'full',
          content: 'embed',
        },
      });
      await observeContext(context, options, collectorId);
      return context;
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  };
  // The supplied context is already incognito; the official server must reuse it.
  server = await createConnection(
    { ...config, browser: { ...config.browser, isolated: false } },
    contextGetter,
  );
  const previousClose = server.onclose;
  server.onclose = () => {
    previousClose?.();
    void shutdown();
  };
  const check = setInterval(() => {
    if (
      Date.now() >= options.deadline ||
      fs.existsSync(path.join(options.controlDirectory, 'frontend.stop'))
    )
      void shutdown();
  }, 100);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  try {
    await server.connect(new StdioServerTransport());
    await done;
  } finally {
    clearInterval(check);
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGINT', shutdown);
    await shutdown();
  }
}
module.exports = {
  observeContext,
  readCaptures,
  stopCaptures,
  runFrontendMcp,
  writeJson,
};
if (require.main === module) {
  (async () => {
    if (process.argv[2] === 'summary') {
      const directory = process.argv[3];
      const invocations = fs
        .readdirSync(directory, { withFileTypes: true })
        .filter((e) => e.isDirectory() && validId(e.name));
      const captures = invocations.flatMap((e) =>
        readCaptures(path.join(directory, e.name)),
      );
      process.stdout.write(
        JSON.stringify({
          scope: 'frontend-browser',
          observedAt: new Date().toISOString(),
          state: !captures.length
            ? 'not_started'
            : captures.every((c) => c.captureFinalized)
              ? 'finalized'
              : 'partial',
          captures,
          backendInternal: 'not_connected',
          distributedTrace: 'not_connected',
        }),
      );
      return;
    }
    const options = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
    if (process.argv[2] === 'stop') {
      const status = await stopCaptures(options);
      if (status.state === 'partial') process.exitCode = 2;
      return;
    }
    if (process.argv[2] !== 'serve')
      throw Error('Invalid frontend observation mode');
    await runFrontendMcp(options, {
      createConnection: require('@playwright/mcp').createConnection,
      chromium: require(
        require.resolve('playwright', {
          paths: [
            path.dirname(require.resolve('@playwright/mcp/package.json')),
          ],
        }),
      ).chromium,
      StdioServerTransport: require('@modelcontextprotocol/sdk/server/stdio.js')
        .StdioServerTransport,
    });
  })().catch(() => {
    process.stderr.write(
      'Frontend observation failed; check the pinned Playwright MCP image and capture files.\n',
    );
    process.exitCode = 1;
  });
}
