const fs = require('node:fs');
const path = require('node:path');
const {
  assertFixedTracked,
  projectDefinition,
  runProject,
} = require('./ci-project.cjs');

function sandbox(executable, cwd, writable) {
  const bwrap = '/usr/bin/bwrap';
  if (process.platform !== 'linux' || !fs.existsSync(bwrap))
    throw Error(
      'Project execution requires Linux bubblewrap at /usr/bin/bwrap.',
    );
  if (
    !/^(?:node|python(?:3(?:\.\d+)?)?)$/.test(path.basename(executable)) ||
    fs.realpathSync(executable) !== executable
  )
    throw Error(
      'Project isolation requires an approved Node.js or Python executable.',
    );
  const safeRuntime = /^\/(?:opt|usr\/local)(?:\/[A-Za-z0-9._+-]+)+$/;
  const standard = executable.startsWith('/usr/bin/');
  const nodeBinary = path.basename(executable) === 'node';
  const runtime = path.dirname(path.dirname(executable));
  if (
    !standard &&
    !nodeBinary &&
    (!safeRuntime.test(runtime) || !executable.startsWith(runtime + '/bin/'))
  )
    throw Error(
      'Python must be installed in /usr/bin or a dedicated runtime under /opt or /usr/local.',
    );
  const exposed = standard
    ? executable
    : '/runtime/bin/' + path.basename(executable);
  const args = [
    '--unshare-all',
    '--new-session',
    '--die-with-parent',
    '--cap-drop',
    'ALL',
    '--clearenv',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--dir',
    '/home',
    '--setenv',
    'HOME',
    '/home',
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'PATH',
    '/runtime/bin:/usr/bin',
    '--setenv',
    'PYTHONDONTWRITEBYTECODE',
    '1',
    ...(standard
      ? []
      : nodeBinary
        ? ['--ro-bind', executable, exposed]
        : ['--ro-bind', runtime, '/runtime']),
    ...(writable ? ['--bind'] : ['--ro-bind']),
    cwd,
    '/source',
    '--chdir',
    '/source',
    '--',
  ];
  return { executable: bwrap, args, exposed };
}

async function isolatedProject(
  command,
  { cwd, timeoutMs, signal, writable = false, beforeRun },
) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw Error('Project execution expired before establishing isolation.');
  const { executable, args, exposed } = sandbox(
    command.executable,
    cwd,
    writable,
  );
  const deadline = Date.now() + timeoutMs;
  const options = { cwd, signal, env: {}, timeoutMs };
  const probe = await runProject(
    executable,
    [...args, exposed, '--version'],
    options,
  );
  const version = probe.stdout?.trim();
  if (
    probe.exitCode !== 0 ||
    probe.stopped ||
    !/^(?:Python )?v?\d+\.\d+\.\d+[a-z0-9.+-]*$/i.test(version ?? '')
  )
    throw Error(
      'Project execution could not establish OS isolation or start the approved interpreter.',
    );
  const remaining = deadline - Date.now();
  if (signal?.aborted || remaining <= 0)
    throw Error('Project execution expired before the approved entry started.');
  beforeRun?.();
  const execution = await runProject(
    executable,
    [...args, exposed, '/source/' + command.entry, ...command.args],
    { ...options, timeoutMs: remaining },
  );
  return { ...execution, interpreter: command.executable, version };
}

async function prepareFixedProject(cwd, env, baseSha, signal, timeoutMs) {
  assertFixedTracked(cwd, env, baseSha);
  const { prepare } = projectDefinition(cwd, env);
  const result = await isolatedProject(prepare, {
    cwd,
    timeoutMs,
    signal,
    writable: true,
  });
  if (result.stopped || result.exitCode !== 0)
    throw Error('The isolated project preparation command failed.');
  assertFixedTracked(cwd, env, baseSha);
  projectDefinition(cwd, env);
}

module.exports = { isolatedProject, prepareFixedProject };
