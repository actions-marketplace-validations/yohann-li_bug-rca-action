const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const observer = path.join(__dirname, 'frontend-observability.cjs');

function withOutput(file, command, args, cwd) {
  const fd = fs.openSync(file, 'w', 0o600);
  try {
    if (command)
      execFileSync(command, args, { cwd, stdio: ['ignore', fd, 'ignore'], timeout: 120_000 });
  } finally {
    fs.closeSync(fd);
  }
}

function collectSandboxArtifacts(workspace, repos) {
  const rca = path.join(workspace, '.rca');
  const out = path.join(rca, 'out');
  const evidence = path.join(rca, 'evidence');
  const frontend = path.join(rca, 'frontend-observability');
  const [repoKey, baseSha, extra] = (repos ?? '').split(':');
  if (extra !== undefined || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(repoKey) || !/^[a-f0-9]{40}$/.test(baseSha ?? ''))
    throw Error('Invalid pinned repository for artifact collection');
  const repo = path.join(workspace, repoKey);
  const diff = path.join(out, repoKey + '.diff');
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(path.join(repo, '.git'), { throwIfNoEntry: false })?.isDirectory()) {
    const paths = ['--', '.', ':(exclude)node_modules', ':(exclude,glob)**/node_modules/**', ':(exclude,glob)**/.env.local'];
    try {
      execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'add', '-N', ...paths], {
        cwd: repo, stdio: 'ignore', timeout: 120_000,
      });
    } catch {
      // Keep tracked changes if Git cannot stage intent-to-add entries.
    }
    withOutput(diff, 'git', ['-c', 'core.quotepath=false', 'diff', '--no-ext-diff', '--no-textconv', baseSha, ...paths], repo);
  } else {
    withOutput(diff);
  }
  if (!fs.lstatSync(frontend, { throwIfNoEntry: false })?.isDirectory()) return;
  const transport = path.join(rca, 'runtime', 'transport');
  for (const entry of fs.readdirSync(transport, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entry.name)) continue;
    const options = path.join(transport, entry.name, 'frontend-options.json');
    if (!fs.lstatSync(options, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      execFileSync(process.execPath, [observer, 'stop', options], { stdio: 'ignore', timeout: 16_000 });
    } catch {
      // Archive partial captures when capture shutdown could not be confirmed.
    }
  }
  execFileSync('tar', ['-czf', 'evidence/frontend-observability.tar.gz', 'frontend-observability'], {
    cwd: rca, stdio: 'ignore', timeout: 120_000,
  });
  withOutput(path.join(evidence, 'frontend-observability.json'), process.execPath, [observer, 'summary', frontend]);
}

module.exports = { collectSandboxArtifacts };
if (require.main === module) {
  try {
    collectSandboxArtifacts('/workspace', process.env.RCA_REPOS);
  } catch (error) {
    process.stderr.write(String(error.message) + '\n');
    process.exitCode = 1;
  }
}
