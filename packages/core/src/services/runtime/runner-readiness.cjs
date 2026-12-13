const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const {
  provider,
  resolveProviderCli,
  resolveRuntime,
} = require('./acpx-session-config.cjs');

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

function initialize(adapter, workspace, config) {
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
    const allowedAgentEnv = [
      'CODEX_PATH',
      'CLAUDE_CODE_EXECUTABLE',
      'NO_BROWSER',
      ...(config.localCodex ? ['CODEX_HOME'] : []),
    ];
    const child = spawn(adapter[0], adapter.slice(1), {
      cwd: workspace,
      detached: grouped,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...baseEnv,
        ...Object.fromEntries(
          Object.entries(config.agentProcessEnv).filter(([key]) =>
            allowedAgentEnv.includes(key),
          ),
        ),
      },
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
  let dependencies;
  try {
    const entry = resolveRuntime(runtimeModulesDir);
    const runtime = await import(pathToFileURL(entry).href);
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
  let config;
  try {
    config = provider(
      process.env,
      workspace,
      {},
      undefined,
      undefined,
      false,
      runtimeModulesDir,
    );
    if (config.useDefault) {
      const adapter = packageVersion(config.adapter[1]);
      dependencies[adapter[0]] = adapter[1];
      const cli = resolveProviderCli(config.agent, runtimeModulesDir, process.env);
      const versionEnv = Object.fromEntries(
        ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'HOME', 'USERPROFILE']
          .filter((key) => process.env[key] !== undefined)
          .map((key) => [key, process.env[key]]),
      );
      const isWinBatch =
        process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cli);
      const result = execFileSync(
        cli.endsWith('.js')
          ? process.execPath
          : isWinBatch
            ? process.env.ComSpec || 'cmd.exe'
            : cli,
        cli.endsWith('.js')
          ? [cli, '--version']
          : isWinBatch
            ? ['/d', '/s', '/c', cli, '--version']
            : ['--version'],
        {
          cwd: workspace,
          timeout: 4000,
          killSignal: 'SIGKILL',
          maxBuffer: 8192,
          windowsHide: true,
          env: versionEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const versionText = result.toString('utf8').trim();
      if (!versionText) throw Error('Provider CLI version unavailable.');
      if (config.agent === 'codex') {
        let resolved;
        try {
          resolved = packageVersion(fs.realpathSync(cli));
        } catch {}
        const parsed = /\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\b/.exec(
          versionText,
        )?.[1];
        if (resolved && resolved[0] === '@openai/codex')
          dependencies[resolved[0]] = resolved[1];
        else if (parsed) dependencies['@openai/codex'] = parsed;
        else if (resolved) dependencies[resolved[0]] = resolved[1];
        else throw Error('Codex CLI version unavailable.');
      } else {
        const [cliName, cliVersion] = packageVersion(fs.realpathSync(cli));
        dependencies[cliName] = cliVersion;
      }
      if (config.agent === 'claude') {
        const sdk = require.resolve('@anthropic-ai/claude-agent-sdk', {
          paths: [path.dirname(config.adapter[1])],
        });
        const [sdkName, sdkVersion] = packageVersion(sdk);
        dependencies[sdkName] = sdkVersion;
      }
    }
    if (!(await initialize(config.adapter, workspace, config)))
      throw Error('ACP initialization failed.');
  } catch {
    return { ready: false, code: 'adapter' };
  }
  return {
    ready: true,
    protocol: runnerProtocol,
    node: process.version,
    agent: config.agent,
    adapter: config.useDefault ? 'official' : 'configured',
    dependencies,
    sha256: runnerDigest(),
  };
}

module.exports = { probe, runnerProtocol };
