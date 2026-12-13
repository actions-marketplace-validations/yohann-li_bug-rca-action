async function startProviderDiagnostics(directory, env = process.env, Buffer = globalThis.Buffer, options = {}) {
  const http = require('node:http'),
    https = require('node:https'),
    fs = require('node:fs'),
    path = require('node:path'),
    crypto = require('node:crypto'),
    zlib = require('node:zlib');
  if (env.BUG_RCA_CODEX_SUBSCRIPTION === '1') {
    // The app-server talks directly to the official endpoint. Do not mirror
    // credentialed protocol streams into the archive.
    const journal = path.join(directory, 'diagnostics.jsonl');
    const status = path.join(directory, 'capture-status.json');
    fs.writeFileSync(journal, JSON.stringify({ event: 'capture.start', mode: 'subscription-metadata', timestamp: new Date().toISOString() }) + '\n', { mode: 0o600 });
    const setStatus = (complete) => fs.writeFileSync(status,
      JSON.stringify({ complete, truncated: false, failed: false }), { mode: 0o600 });
    setStatus(false);
    function tokens() {
      try {
        const { tokens } = JSON.parse(fs.readFileSync(path.join(env.CODEX_HOME, 'auth.json'), 'utf8'));
        return [tokens.id_token, tokens.access_token, tokens.refresh_token].filter((value) => typeof value === 'string' && value.length >= 4);
      } catch { return []; }
    }
    const initial = tokens();
    let complete = false;
    return {
      record({ event, code, data, message }) {
        const row = { event, timestamp: new Date().toISOString() };
        if (event === 'cli.invocation_exit') row.code = code;
        else if (event === 'sessions.failure' || event === 'cli.monitor_error') {
          let text = String(data?.message ?? message ?? '');
          for (const token of [...initial, ...tokens()]) text = text.split(token).join('[REDACTED]');
          row.message = text.replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
            .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]').slice(0, 600);
        } else return;
        fs.appendFileSync(journal, JSON.stringify(row) + '\n');
      },
      stop() {
        if (complete) return;
        complete = true;
        setStatus(true);
      },
      textStream: () => ({ write() {}, end() {} }),
    };
  }
  const {
    providerSettings,
    validateProviderUrl,
    codexAuthMode,
  } = require('./provider-config.cjs');
  const { agent, baseUrl } = providerSettings(env.BUG_RCA_AGENT);
  const authMode = codexAuthMode(env.BUG_RCA_CODEX_AUTH);
  if (agent === 'codex' && authMode === 'local') {
    const { resolveLocalCodexHome } = require('./acpx-session-config.cjs');
    const journalName = options?.journalFile ?? 'diagnostics.jsonl';
    if (typeof journalName !== 'string' || !/^[A-Za-z0-9._-]+\.jsonl$/.test(journalName))
      throw Error('Invalid diagnostics journal filename');
    const journal = path.join(directory, journalName);
    const statusFile = path.join(directory, 'capture-status.json');
    const codexHome = resolveLocalCodexHome(env);
    const secrets = [];
    const sensitive =
      /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|password|secret|token|access[-_]?token|refresh[-_]?token|id[-_]?token|.*[-_](?:api[-_]?key|password|secret|token))$/i;
    function readAuthTokens() {
      if (!codexHome) return [];
      try {
        const { tokens } = JSON.parse(
          fs.readFileSync(path.join(codexHome, 'auth.json'), 'utf8'),
        );
        return [
          tokens?.id_token,
          tokens?.access_token,
          tokens?.refresh_token,
        ].filter((value) => typeof value === 'string' && value.length >= 4);
      } catch {
        return [];
      }
    }
    const initialTokens = readAuthTokens();
    const scrubText = (value) => {
      for (const secret of [...initialTokens, ...readAuthTokens(), ...secrets])
        value = value.split(secret).join('[REDACTED]');
      return value
        .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
        .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]')
        .replace(
          /("(?:authorization|api_key|apiKey|password|secret|token|access_token|refresh_token|id_token)"\s*:\s*")[^"\n]*(")/gi,
          '$1[REDACTED]$2',
        );
    };
    const scrub = (value) => {
      if (typeof value === 'string') {
        try {
          const nested = JSON.parse(value);
          if (nested && typeof nested === 'object') {
            const cleaned = JSON.stringify(scrub(nested));
            return cleaned === JSON.stringify(nested) ? value : cleaned;
          }
        } catch {}
        return scrubText(value);
      }
      if (Array.isArray(value)) return value.map(scrub);
      if (value && typeof value === 'object')
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            sensitive.test(key) ? '[REDACTED]' : scrub(item),
          ]),
        );
      return value;
    };
    let written = 0,
      overflow = false,
      failed = false,
      truncated = false,
      stopped = false,
      sealed = false;
    fs.writeFileSync(
      statusFile,
      JSON.stringify({ complete: false, truncated: false, failed: false }),
      { mode: 0o600 },
    );
    const write = (record) => {
      if (sealed) return;
      try {
        truncated ||=
          record.event === 'capture.truncated' ||
          record.truncated === true ||
          record.complete === false;
        if (failed || overflow) return;
        const line =
          JSON.stringify(
            scrub({ ...record, timestamp: new Date().toISOString() }),
          ) + '\n';
        const bytes = Buffer.byteLength(line);
        if (written + bytes > 64 * 1024 * 1024) {
          overflow = true;
          fs.appendFileSync(
            journal,
            JSON.stringify({
              event: 'capture.truncated',
              reason: '64MiB invocation limit',
            }) + '\n',
            { mode: 0o600 },
          );
          return;
        }
        fs.appendFileSync(journal, line, { mode: 0o600 });
        written += bytes;
      } catch {
        failed = true;
      }
    };
    write({
      event: 'capture.start',
      mode: 'local-codex',
      invocationLimitBytes: 64 * 1024 * 1024,
    });
    return {
      record: write,
      addSecret(value) {
        if (typeof value === 'string' && value.length >= 4) secrets.push(value);
      },
      textStream: () => ({ add() {}, write() {}, end() {} }),
      status() {
        return {
          complete: !failed && !truncated && !overflow,
          truncated: truncated || overflow,
          failed,
        };
      },
      stop() {
        if (stopped) return;
        stopped = true;
        write({ event: 'capture.end', overflow, failed });
        sealed = true;
        try {
          fs.writeFileSync(
            statusFile,
            JSON.stringify({
              complete: !failed && !truncated && !overflow,
              truncated: truncated || overflow,
              failed,
            }),
            { mode: 0o600 },
          );
        } catch {
          failed = true;
        }
      },
    };
  }
  const upstream = validateProviderUrl(env[baseUrl], baseUrl);
  const secrets = Object.entries(env)
    .filter(
      ([key, value]) =>
        /key|secret|password|token|credential/i.test(key) &&
        value &&
        value.length >= 4,
    )
    .map(([, value]) => value);
  const sensitive =
    /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|password|secret|token|access[-_]?token|refresh[-_]?token|.*[-_](?:api[-_]?key|password|secret|token))$/i;
  const scrubText = (value) => {
    for (const secret of secrets)
      value = value.split(secret).join('[REDACTED]');
    return value
      .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
      .replace(
        /([?&](?:token|key|api_key|access_token|password|secret)=)[^&\s"']*/gi,
        '$1[REDACTED]',
      )
      .replace(
        /("(?:authorization|api_key|apiKey|password|secret|token|access_token|refresh_token)"\s*:\s*")[^"\n]*(")/gi,
        '$1[REDACTED]$2',
      );
  };
  const scrub = (value) => {
    if (typeof value === 'string') {
      try {
        const nested = JSON.parse(value);
        if (nested && typeof nested === 'object') {
          const cleaned = JSON.stringify(scrub(nested));
          return cleaned === JSON.stringify(nested) ? value : cleaned;
        }
      } catch {}
      return scrubText(value);
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          sensitive.test(key) ? '[REDACTED]' : scrub(item),
        ]),
      );
    return value;
  };
  const file = path.join(directory, 'diagnostics.jsonl');
  let written = 0,
    httpWritten = 0,
    overflow = false,
    httpOverflow = false,
    failed = false,
    truncated = false,
    stopped = false,
    sealed = false;
  // Provider traffic must not exhaust the space reserved for native identity and journals.
  const httpLimit = 32 * 1024 * 1024;
  const statusFile = path.join(directory, 'capture-status.json');
  fs.writeFileSync(
    statusFile,
    JSON.stringify({ complete: false, truncated: false, failed: false }),
    { mode: 0o600 },
  );
  const write = (record) => {
    if (sealed) return;
    try {
      truncated ||=
        record.event === 'capture.truncated' ||
        record.bodyTruncated === true ||
        record.bodyUnavailable === true ||
        record.truncated === true ||
        record.complete === false;
      if (failed || overflow) return;
      const wire =
        typeof record.event === 'string' && record.event.startsWith('http.');
      if (wire && httpOverflow) return;
      const line =
        JSON.stringify(
          scrub({ ...record, timestamp: new Date().toISOString() }),
        ) + '\n';
      const bytes = Buffer.byteLength(line);
      if (wire && httpWritten + bytes > httpLimit) {
        httpOverflow = true;
        truncated = true;
        write({
          event: 'capture.truncated',
          source: 'http',
          reason: '32MiB HTTP budget; ACP session event space reserved',
          limitBytes: httpLimit,
        });
        return;
      }
      if (written + bytes > 64 * 1024 * 1024) {
        overflow = true;
        fs.appendFileSync(
          file,
          JSON.stringify({
            event: 'capture.truncated',
            reason: '64MiB invocation limit',
          }) + '\n',
          { mode: 0o600 },
        );
        return;
      }
      fs.appendFileSync(file, line, { mode: 0o600 });
      written += bytes;
      if (wire) httpWritten += bytes;
    } catch {
      failed = true;
    }
  };
  // Keep UTF-8 and credentials intact across transport chunks before redaction.
  const streams = new Set(),
    finalizers = new Set();
  const textStream = (event, fields = {}) => {
    const decoder = new (require('node:string_decoder').StringDecoder)('utf8');
    let pending = '',
      ended = false,
      dropping = false,
      sequence = 0;
    const emit = () => {
      write({ event, ...fields, sequence: sequence++, data: pending });
      pending = '';
    };
    const consume = (text) => {
      for (const part of text.split(/(?<=\n)/)) {
        pending += part;
        if (pending.length > 16 * 1024 * 1024) {
          pending = '';
          dropping = true;
          write({
            event: 'capture.truncated',
            source: event,
            ...fields,
            reason: 'Diagnostic line exceeds 16MiB',
          });
        }
        if (part.endsWith('\n')) {
          if (!dropping) emit();
          pending = '';
          dropping = false;
        }
      }
    };
    const stream = {
      add(chunk) {
        if (!ended) consume(decoder.write(chunk));
      },
      end() {
        if (ended) return;
        consume(decoder.end());
        if (pending && !dropping) emit();
        ended = true;
        streams.delete(stream);
      },
    };
    streams.add(stream);
    return stream;
  };
  const capture = () => {
    let bytes = 0;
    const chunks = [];
    return {
      add(chunk) {
        bytes += chunk.length;
        if (bytes <= 16 * 1024 * 1024) chunks.push(chunk);
        else chunks.length = 0;
      },
      body(encoding) {
        if (bytes > 16 * 1024 * 1024)
          return {
            bytes,
            bodyTruncated: true,
            body: '[body omitted: 16MiB limit]',
          };
        let data = Buffer.concat(chunks);
        try {
          if (encoding === 'gzip')
            data = zlib.gunzipSync(data, { maxOutputLength: 16 * 1024 * 1024 });
          else if (encoding === 'br')
            data = zlib.brotliDecompressSync(data, {
              maxOutputLength: 16 * 1024 * 1024,
            });
          else if (encoding === 'deflate')
            data = zlib.inflateSync(data, {
              maxOutputLength: 16 * 1024 * 1024,
            });
          else if (encoding && encoding !== 'identity') throw Error();
        } catch {
          return {
            bytes,
            bodyUnavailable: true,
            body: '[unsupported, invalid or oversized compressed body]',
          };
        }
        const text = data.toString('utf8');
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
        return { bytes, bodyTruncated: false, body };
      },
    };
  };
  const active = new Set();
  const server = http.createServer((request, response) => {
    const requestId = crypto.randomUUID(),
      started = Date.now(),
      input = capture();
    const incoming = new URL(request.url, 'http://localhost');
    const url = new URL(upstream);
    url.pathname = upstream.pathname.replace(/\/$/, '') + incoming.pathname;
    url.search = incoming.search;
    const headers = {
      ...request.headers,
      host: upstream.host,
      'accept-encoding': 'identity',
    };
    delete headers['proxy-authorization'];
    write({
      event: 'http.request',
      requestId,
      method: request.method,
      url: url.toString(),
      headers: request.headers,
    });
    request.on('data', (chunk) => input.add(chunk));
    let inputEnded = false,
      inputRecorded = false;
    const finishInput = () => {
      if (inputRecorded) return;
      inputRecorded = true;
      finalizers.delete(finishInput);
      write({
        event: 'http.request_body',
        requestId,
        complete: inputEnded,
        ...input.body(request.headers['content-encoding']),
      });
    };
    finalizers.add(finishInput);
    request.on('end', () => {
      inputEnded = true;
      finishInput();
    });
    request.on('aborted', finishInput);
    const outgoing = (url.protocol === 'https:' ? https : http).request(
      url,
      { method: request.method, headers },
      (result) => {
        if (
          result.statusCode >= 300 &&
          result.statusCode < 400 &&
          result.headers.location
        ) {
          write({
            event: 'http.redirect_blocked',
            requestId,
            status: result.statusCode,
            complete: false,
          });
          result.resume();
          response.writeHead(502, {
            'content-type': 'text/plain; charset=utf-8',
          });
          response.end(
            `Model service returned a redirect: configure ${baseUrl} to the actual service endpoint and retry`,
          );
          return;
        }
        const output = capture();
        let ended = false,
          recorded = false;
        const streaming =
          String(result.headers['content-type'] || '').includes(
            'text/event-stream',
          ) &&
          (!result.headers['content-encoding'] ||
            result.headers['content-encoding'] === 'identity')
            ? textStream('http.response_stream', { requestId })
            : null;
        const finishOutput = () => {
          if (recorded) return;
          recorded = true;
          streaming?.end();
          finalizers.delete(finishOutput);
          write({
            event: 'http.response_body',
            requestId,
            complete: ended,
            status: result.statusCode,
            durationMs: Date.now() - started,
            ...output.body(result.headers['content-encoding']),
          });
        };
        finalizers.add(finishOutput);
        write({
          event: 'http.response',
          requestId,
          status: result.statusCode,
          headers: result.headers,
          durationMs: Date.now() - started,
        });
        response.writeHead(result.statusCode, result.headers);
        result.on('data', (chunk) => {
          output.add(chunk);
          streaming?.add(chunk);
        });
        result.on('end', () => {
          ended = true;
          finishOutput();
        });
        result.on('close', finishOutput);
        result.on('error', (error) => {
          write({
            event: 'http.response_error',
            requestId,
            code: error.code || 'unknown',
            message: error.message,
          });
          finishOutput();
          response.destroy();
        });
        result.pipe(response);
      },
    );
    active.add(outgoing);
    outgoing.on('close', () => active.delete(outgoing));
    outgoing.on('error', (error) => {
      write({
        event: 'http.error',
        requestId,
        code: error.code || 'unknown',
        message: error.message,
        durationMs: Date.now() - started,
      });
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.on('aborted', () => outgoing.destroy());
    response.on('close', () => {
      if (!response.writableFinished) outgoing.destroy();
    });
    request.pipe(outgoing);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  write({
    event: 'capture.start',
    upstream: upstream.toString(),
    bodyLimitBytes: 16 * 1024 * 1024,
    httpLimitBytes: httpLimit,
    invocationLimitBytes: 64 * 1024 * 1024,
  });
  return {
    record: write,
    addSecret(value) {
      if (typeof value === 'string' && value.length >= 4) secrets.push(value);
    },
    textStream,
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    stop() {
      if (stopped) return;
      stopped = true;
      const pending = active.size > 0;
      for (const finish of [...finalizers]) finish();
      for (const stream of [...streams]) stream.end();
      for (const request of active) request.destroy();
      server.closeAllConnections();
      server.close();
      write({
        event: 'capture.end',
        overflow,
        failed,
        pendingRequests: active.size,
      });
      sealed = true;
      try {
        fs.writeFileSync(
          statusFile,
          JSON.stringify({
            complete: !pending && !failed && !truncated && !overflow,
            truncated: truncated || overflow,
            failed,
          }),
          { mode: 0o600 },
        );
      } catch {}
    },
  };
}

module.exports = { startProviderDiagnostics };
