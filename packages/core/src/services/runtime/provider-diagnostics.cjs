async function startProviderDiagnostics(directory, options = {}) {
  const Buffer = options.buffer ?? globalThis.Buffer;
  const fs = require('node:fs'),
    path = require('node:path');
  const journalName = options?.journalFile ?? 'diagnostics.jsonl';
  if (
    typeof journalName !== 'string' ||
    !/^[A-Za-z0-9._-]+\.jsonl$/.test(journalName)
  )
    throw Error('Invalid diagnostics journal filename');
  const journal = path.join(directory, journalName);
  const statusFile = path.join(directory, 'capture-status.json');
  const secrets = [];
  const sensitive =
    /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_]?key|password|secret|token|access[-_]?token|refresh[-_]?token|id[-_]?token|.*[-_](?:api[-_]?key|password|secret|token))$/i;
  const scrubText = (value) => {
    for (const secret of secrets)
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
    mode: 'acp',
    invocationLimitBytes: 64 * 1024 * 1024,
  });
  const streams = new Set();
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
  return {
    record: write,
    addSecret(value) {
      if (typeof value === 'string' && value.length >= 4) secrets.push(value);
    },
    textStream,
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
      for (const stream of [...streams]) stream.end();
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

module.exports = { startProviderDiagnostics };
