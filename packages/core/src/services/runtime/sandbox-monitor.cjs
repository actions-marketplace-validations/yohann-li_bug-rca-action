const fs = require('node:fs'),
  path = require('node:path');
const { startProviderDiagnostics } = require('./provider-diagnostics.cjs');
const { runAcpxSessions } = require('./acpx-sessions.cjs');
const dir = process.argv[2],
  p = JSON.parse(fs.readFileSync(path.join(dir, 'request.json'), 'utf8'));

let diagnostic;
let finished = false;
const finish = (code) => {
  if (finished) return;
  finished = true;
  const owned = path.join(dir, 'owned-processes.json');
  try {
    if (fs.existsSync(owned))
      diagnostic?.record({
        event: 'cli.process_cleanup',
        processes: JSON.parse(fs.readFileSync(owned, 'utf8')),
      });
  } catch {
    diagnostic?.record({
      event: 'cli.process_cleanup_unreadable',
      complete: false,
    });
  }
  diagnostic?.record({
    event: 'cli.invocation_exit',
    code,
    cancelled: fs.existsSync(dir + '.cancel'),
  });
  diagnostic?.stop();
  fs.writeFileSync(path.join(dir, 'exit.tmp'), JSON.stringify({ code }), {
    mode: 0o600,
  });
  fs.renameSync(path.join(dir, 'exit.tmp'), path.join(dir, 'exit.json'));
};
if (fs.existsSync(dir + '.cancel')) {
  finish(143);
  process.exit(0);
}
(async () => {
  try {
    diagnostic = await startProviderDiagnostics(dir);
    if (fs.existsSync(dir + '.cancel')) {
      finish(143);
      return;
    }
    if (p.mode !== 'acpx-sessions' && p.mode !== 'acpx-screenshot')
      throw Error('Invalid ACP invocation mode');
    finish(await runAcpxSessions(dir, p, diagnostic));
  } catch (error) {
    diagnostic?.record({
      event: 'cli.monitor_error',
      message: String(error?.message || error),
      complete: false,
    });
    finish(255);
  }
})();
