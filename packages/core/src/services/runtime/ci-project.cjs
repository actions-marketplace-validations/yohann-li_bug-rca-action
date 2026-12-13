const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const commandFile = '.ci/project.json';
const relativeEntry = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[\w.-]+(?:\/[\w.-]+)*$/;
const commandName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const outputLimit = 8192;

function git(cwd, env, ...args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    env,
    timeout: 5000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

function assertFixedTracked(cwd, env, commit) {
  if (
    !/^[a-f0-9]{40}$/.test(commit) ||
    git(cwd, env, 'rev-parse', 'HEAD') !== commit ||
    git(cwd, env, 'status', '--porcelain', '--untracked-files=no')
  )
    throw Error(
      'Project execution requires unchanged tracked files at the fixed commit.',
    );
}

function pinnedFile(cwd, env, relative, maxBytes) {
  if (
    typeof relative !== 'string' ||
    relative.length > 256 ||
    !relativeEntry.test(relative)
  )
    throw Error('Invalid project entry path.');
  const file = path.join(cwd, relative);
  const info = fs.lstatSync(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > maxBytes ||
    fs.realpathSync(file) !== file
  )
    throw Error(
      'Project entry must be a regular file inside the fixed checkout.',
    );
  const contents = fs.readFileSync(file);
  const expected = git(cwd, env, 'rev-parse', '--verify', 'HEAD:' + relative);
  const actual = execFileSync(
    'git',
    ['hash-object', '--stdin', '--path=' + relative],
    {
      cwd,
      env,
      timeout: 5000,
      input: contents,
      encoding: 'utf8',
    },
  ).trim();
  if (actual !== expected)
    throw Error('Project entry changed from the fixed commit.');
  return { file, contents };
}

function projectDefinition(cwd, env) {
  const value = JSON.parse(pinnedFile(cwd, env, commandFile, 8192).contents);
  if (!value || Object.keys(value).sort().join(',') !== 'prepare,test')
    throw Error('Define prepare and test in ' + commandFile + '.');
  return {
    prepare: projectCommand(value.prepare, cwd, env),
    test: projectCommand(value.test, cwd, env),
  };
}

function interpreterPath(name, search = '') {
  if (typeof name !== 'string' || !commandName.test(name))
    throw Error('Configure a project interpreter name from PATH.');
  for (const directory of search
    .split(path.delimiter)
    .filter(path.isAbsolute)) {
    const candidate = path.join(
      directory,
      name + (process.platform === 'win32' ? '.exe' : ''),
    );
    try {
      const file = fs.realpathSync(candidate);
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {}
  }
  throw Error('Project interpreter is unavailable: ' + name);
}

function projectCommand(command, cwd, env) {
  const { interpreter, entry, args = [] } = command ?? {};
  if (
    !command ||
    Object.keys(command).some(
      (key) => !['interpreter', 'entry', 'args'].includes(key),
    ) ||
    !Array.isArray(args) ||
    args.length > 24 ||
    !args.every(
      (arg) =>
        typeof arg === 'string' && arg.length <= 1024 && !/[\r\n\0]/.test(arg),
    )
  )
    throw Error('Invalid project command.');
  const executable = interpreterPath(interpreter, env.PATH ?? env.Path);
  const { file, contents } = pinnedFile(cwd, env, entry, 262144);
  return { executable, entry, file, contents, args };
}

function runProject(executable, args, { cwd, env, timeoutMs, signal }) {
  if (signal?.aborted)
    return Promise.resolve({ stopped: 'cancelled', exitCode: null });
  const grouped = process.platform !== 'win32';
  const child = spawn(executable, args, {
    cwd,
    env,
    detached: grouped,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let stopped;
    let bytes = 0;
    function reap() {
      try {
        if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') stopped ??= 'cleanup_failed';
      }
    }
    const stop = (reason) => {
      stopped ??= reason;
      reap();
    };
    const cancel = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), timeoutMs);
    const collect = (capture) => (chunk) => {
      bytes += chunk.length;
      if (bytes > outputLimit) stop('output_limit');
      else capture?.(chunk);
    };
    const outputDecoder = new StringDecoder('utf8');
    const errorDecoder = new StringDecoder('utf8');
    child.stdout.on(
      'data',
      collect((chunk) => {
        stdout += outputDecoder.write(chunk);
      }),
    );
    child.stderr.on(
      'data',
      collect((chunk) => {
        stderr += errorDecoder.write(chunk);
      }),
    );
    child.once('error', () => {
      stopped ??= 'spawn_failed';
    });
    child.once('exit', reap);
    child.once('close', (exitCode, signalName) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve({
        stdout: stdout + outputDecoder.end(),
        stderr: stderr + errorDecoder.end(),
        outputBytes: bytes,
        exitCode,
        signal: signalName,
        stopped,
      });
    });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

module.exports = {
  commandFile,
  git,
  assertFixedTracked,
  interpreterPath,
  pinnedFile,
  projectDefinition,
  runProject,
};
