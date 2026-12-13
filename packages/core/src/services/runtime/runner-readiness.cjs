const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { provider, isolatedHome } = require('./provider-config.cjs');
const { resolveRuntime } = require('./acpx-session-config.cjs');

const runnerProtocol = 1;

function packageVersion(entry) {
  for (
    let directory = path.dirname(entry);
    ;
    directory = path.dirname(directory)
  ) {
    try {
      const { name, version } = JSON.parse(
        fs.readFileSync(path.join(directory, 'package.json'), 'utf8'),
      );
      if (name && version) return [name, version];
    } catch {}
    if (directory === path.dirname(directory))
      throw Error('Package version unavailable.');
  }
}

function runnerDigest() {
  const hash = createHash('sha256');
  for (const name of fs
    .readdirSync(__dirname, { withFileTypes: true })
    .filter((item) => item.isFile() && item.name.endsWith('.cjs'))
    .map((item) => item.name)
    .sort()) {
    const content = fs.readFileSync(path.join(__dirname, name));
    hash.update(JSON.stringify([name, content.length])).update(content);
  }
  return hash.digest('hex');
}

function initialize(adapter, workspace, launchEnv) {
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32';
    const baseEnv = Object.fromEntries(
      [
        'PATH',
        'SystemRoot',
        'ComSpec',
        'PATHEXT',
        'HOME',
        'USERPROFILE',
        'TMPDIR',
        'TEMP',
        'TMP',
      ]
        .filter((key) => process.env[key] !== undefined)
        .map((key) => [key, process.env[key]]),
    );
    const child = spawn(adapter[0], adapter.slice(1), {
      cwd: workspace,
      detached: grouped,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...baseEnv, ...launchEnv },
    });
    let buffer = '';
    let supported = false;
    const kill = () => {
      try {
        if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {}
    };
    const timer = setTimeout(kill, 8000);
    child.once('error', kill);
    child.once('exit', kill);
    child.once('close', () => {
      clearTimeout(timer);
      resolve(supported);
    });
    child.stdin.on('error', kill);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 65536) return kill();
      for (
        let end = buffer.indexOf('\n');
        end >= 0;
        end = buffer.indexOf('\n')
      ) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const message = JSON.parse(line);
          if (message.jsonrpc === '2.0' && message.id === 1) {
            supported = message.result?.protocolVersion === 1;
            // Let the Windows adapter close its app-server and SQLite handles
            // before removing the temporary home. The deadline still applies.
            if (!grouped) return child.stdin.end();
            return kill();
          }
        } catch {
          return kill();
        }
      }
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'bug-rca', version: '1' },
        },
      }) + '\n',
    );
  });
}

async function probe(request, workspace, runtimeModulesDir) {
  if (request?.protocol !== runnerProtocol || Object.keys(request).length !== 1)
    return { ready: false, code: 'protocol' };
  if (!process.versions.node.startsWith('24.'))
    return { ready: false, code: 'node' };
  let dependencies, runtime;
  try {
    const entry = resolveRuntime(runtimeModulesDir);
    runtime = await import(pathToFileURL(entry).href);
    if (
      ![
        'createAcpRuntime',
        'createFileSessionStore',
        'createAgentRegistry',
      ].every((key) => typeof runtime[key] === 'function')
    )
      throw Error('Unsupported runtime.');
    dependencies = Object.fromEntries([packageVersion(entry)]);
  } catch {
    return { ready: false, code: 'acpx_runtime' };
  }
  let config, probeHome;
  try {
    config = provider(process.env, workspace);
    let adapter = config.adapter;
    if (!adapter) {
      // Inspect the installed ACP entry without fetching packages or opening
      // an authenticated session. Actual sessions use acpx's native registry.
      const registry = runtime.createAgentRegistry();
      const launch = registry.inspect(config.agent)?.launch;
      if (launch?.kind !== 'installed') throw Error('ACP adapter unavailable.');
      adapter = launch.argv;
    }
    probeHome = fs.mkdtempSync(path.join(workspace, '.rca-probe-'));
    if (!(await initialize(adapter, workspace, isolatedHome(probeHome))))
      throw Error('ACP initialization failed.');
  } catch {
    return { ready: false, code: 'adapter' };
  } finally {
    if (probeHome) fs.rmSync(probeHome, { recursive: true, force: true, maxRetries: 3 });
  }
  return {
    ready: true,
    protocol: runnerProtocol,
    node: process.version,
    agent: config.agent,
    adapter: config.adapter ? 'configured' : 'official',
    dependencies,
    sha256: runnerDigest(),
  };
}

module.exports = { probe, runnerProtocol };
