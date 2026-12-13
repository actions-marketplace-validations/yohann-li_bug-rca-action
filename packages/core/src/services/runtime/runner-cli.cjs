const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { parseArgs } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const tree = require('./sandbox-process-tree.cjs');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const diagnosticLimit = 65 * 1024 * 1024;
const readSize = 256 * 1024;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function isDirectory(dir) {
  return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
}

function writePrivate(file, content) {
  fs.writeFileSync(file, content, { mode: 0o600 });
}

async function start(root, dir, request, workspace, runtimeModulesDir) {
  const { invocation, input, mode, role } = request;
  if (
    Object.keys(request).some((key) => !['invocation', 'input', 'mode', 'role'].includes(key)) ||
    !['acpx-sessions', 'acpx-screenshot'].includes(mode) ||
    typeof input !== 'string' ||
    (role !== undefined && typeof role !== 'string')
  ) throw Error('Invalid start request');

  const fingerprint = createHash('sha256')
    .update(JSON.stringify([input, mode, role]))
    .digest('hex');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!isDirectory(root)) throw Error('Invalid transport directory');
  if (isDirectory(dir)) {
    if (readJson(path.join(dir, 'request.json')).fingerprint !== fingerprint)
      throw Error('Invocation fingerprint conflict');
    return { accepted: true };
  }
  if (fs.existsSync(dir + '.cancel')) throw Error('Invocation cancelled');

  const staging = fs.mkdtempSync(path.join(root, '.start-'));
  try {
    writePrivate(path.join(staging, 'request.json'), JSON.stringify({
      invocation, fingerprint, role, mode, workspace, runtimeModulesDir: runtimeModulesDir ?? null,
    }));
    writePrivate(path.join(staging, 'input.jsonl'), input);
    writePrivate(path.join(staging, 'events.jsonl'), '');
    try {
      fs.renameSync(staging, dir);
    } catch (error) {
      if (!isDirectory(dir) || readJson(path.join(dir, 'request.json')).fingerprint !== fingerprint)
        throw error;
      return { accepted: true };
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }

  const monitor = spawn(process.execPath, [path.join(__dirname, 'sandbox-monitor.cjs'), dir], {
    detached: true, stdio: 'ignore', cwd: workspace,
  });
  await new Promise((resolve) => {
    monitor.once('error', () => {
      writePrivate(path.join(dir, 'exit.json'), JSON.stringify({ code: 255 }));
      resolve();
    });
    monitor.once('spawn', () => {
      writePrivate(path.join(dir, 'monitor.pid'), String(monitor.pid));
      monitor.unref();
      resolve();
    });
  });
  return { accepted: true };
}

function cursorValid(cursor) {
  return Number.isSafeInteger(cursor) && cursor >= 0;
}

function readChunk(file, cursor, limit, maxSize = Infinity) {
  if (!cursorValid(cursor)) throw Error('Invalid cursor');
  const entry = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.nlink !== 1) throw Error('Unsafe transport file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.ino !== entry.ino || stat.dev !== entry.dev || stat.nlink !== 1 ||
        cursor > stat.size || stat.size > maxSize) throw Error('Invalid transport file');
    const data = Buffer.alloc(Math.min(stat.size - cursor, limit));
    const count = fs.readSync(fd, data, 0, data.length, cursor);
    const next = cursor + count;
    return { cursor, next, eof: next === stat.size, data: data.subarray(0, count).toString('base64') };
  } finally {
    fs.closeSync(fd);
  }
}

function monitorAlive(dir) {
  const pidFile = path.join(dir, 'monitor.pid');
  if (!fs.existsSync(pidFile)) {
    // The invocation directory is published before the monitor PID is available.
    return Date.now() - fs.statSync(dir).mtimeMs < 5000;
  }
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 1) return false;
    process.kill(pid, 0);
    if (process.platform !== 'linux') return true;
    const monitor = tree.monitorIdentity(dir);
    return !!monitor && !['Z', 'X'].includes(monitor.state);
  } catch {
    return false;
  }
}

function readEvents(dir, { cursor, diagnosticCursor }) {
  if (!cursorValid(cursor)) throw Error('Invalid cursor');
  if (!isDirectory(dir)) return { state: 'missing' };
  const exitFile = path.join(dir, 'exit.json');
  const alive = monitorAlive(dir);
  const exit = fs.existsSync(exitFile) ? readJson(exitFile) : null;
  const packet = readChunk(path.join(dir, 'events.jsonl'), cursor, readSize);
  if (!packet) throw Error('Missing event journal');
  let diagnostic;
  if (cursorValid(diagnosticCursor)) {
    try {
      const chunk = readChunk(path.join(dir, 'diagnostics.jsonl'), diagnosticCursor, readSize, diagnosticLimit);
      if (chunk) diagnostic = { cursor: chunk.cursor, next: chunk.next, data: chunk.data };
    } catch {
      diagnostic = { failed: true };
    }
  }
  return { state: exit ? 'finished' : alive ? 'running' : 'lost', ...packet, code: exit?.code ?? null, diagnostic };
}

function diagnostics(dir, cursor) {
  const chunk = readChunk(path.join(dir, 'diagnostics.jsonl'), cursor, 4 * 1024 * 1024, diagnosticLimit);
  if (!chunk) return { available: false };
  const status = path.join(dir, 'capture-status.json');
  return {
    available: true,
    ...chunk,
    captureStatus: fs.lstatSync(status, { throwIfNoEntry: false })?.isFile() ? readJson(status) : null,
  };
}

async function cancel(root, dir) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!isDirectory(root)) throw Error('Invalid transport directory');
  try {
    fs.writeFileSync(dir + '.cancel', '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const deadline = Date.now() + 26_000;
  while (Date.now() < deadline) {
    if (!isDirectory(dir) || fs.existsSync(path.join(dir, 'exit.json'))) return { cancelled: true };
    if (Date.now() >= deadline - 5000)
      tree.reapOwned(tree.freezeOwned(dir));
    await delay(50);
  }
  return { cancelled: false };
}

async function main() {
  const [operation, ...args] = process.argv.slice(2);
  const { values } = parseArgs({
    args,
    options: {
      workspace: { type: 'string' },
      'transport-root': { type: 'string' },
      'runtime-modules-dir': { type: 'string' },
    },
  });
  const workspace = path.resolve(values.workspace ?? '/workspace');
  const root = path.resolve(values['transport-root'] ?? path.join(workspace, '.rca/runtime/transport'));
  const runtimeModulesDir = values['runtime-modules-dir'] ??
    (__dirname === '/seed/.rca-runner' ? '/opt/rca/acpx' : undefined);
  const request = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (operation === 'probe')
    return require('./runner-readiness.cjs').probe(request, workspace, runtimeModulesDir);
  if (operation === 'list-diagnostics') {
    return isDirectory(root) ? fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && uuid.test(entry.name))
      .map(({ name: id }) => ({ id, finished: fs.existsSync(path.join(root, id, 'exit.json')) })) : [];
  }
  if (typeof request?.invocation !== 'string' || !uuid.test(request.invocation))
    throw Error('Invalid invocation');
  const dir = path.join(root, request.invocation);
  switch (operation) {
    case 'start': return start(root, dir, request, workspace, runtimeModulesDir);
    case 'read': return readEvents(dir, request);
    case 'cancel': return cancel(root, dir);
    case 'diagnostics':
      if (!cursorValid(request.cursor)) throw Error('Invalid diagnostic cursor');
      return isDirectory(dir) ? diagnostics(dir, request.cursor) : { available: false };
    default: throw Error('Unknown runner operation');
  }
}

main().then(
  (packet) => process.stdout.write(JSON.stringify(packet)),
  () => process.stdout.write(JSON.stringify({ protocolError: true })),
);
