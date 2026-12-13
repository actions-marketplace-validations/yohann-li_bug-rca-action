const fs = require('node:fs'),
  path = require('node:path');
const exitedPids = new Set();
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}
function readTrackedNonLinux(dir) {
  try {
    const previous = JSON.parse(
      fs.readFileSync(path.join(dir, 'owned-processes.json'), 'utf8'),
    );
    if (!Array.isArray(previous)) return [];
    const byPid = new Map();
    for (const item of previous) {
      if (
        Number.isSafeInteger(item?.pid) &&
        item.pid > 1 &&
        item.pid !== process.pid
      )
        byPid.set(item.pid, { pid: item.pid });
    }
    return [...byPid.values()];
  } catch {
    return [];
  }
}
function stat(pid) {
  try {
    const text = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'),
      fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return {
      pid,
      ppid: Number(fields[1]),
      start: fields[19],
      state: fields[0],
    };
  } catch {
    return null;
  }
}
function same(p) {
  const now = stat(p.pid);
  return now && now.start === p.start && !['Z', 'X'].includes(now.state);
}
function monitorIdentity(dir) {
  try {
    const pid = Number(fs.readFileSync(path.join(dir, 'monitor.pid'), 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    const identity = stat(pid);
    const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
    return identity && args[1] === path.join(__dirname, 'sandbox-monitor.cjs') &&
      args[2] === dir ? identity : null;
  } catch {
    return null;
  }
}
function collectOwned(dir, freeze) {
  const invocation = path.basename(dir);
  if (!/^[a-f0-9-]{36}$/.test(invocation)) throw Error('invalid invocation');
  if (process.platform !== 'linux') {
    const alive = readTrackedNonLinux(dir).filter(
      ({ pid }) => !exitedPids.has(pid) && pidAlive(pid),
    );
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
      saveOwned(dir, alive);
    return alive;
  }
  const root = monitorIdentity(dir)?.pid ?? 0;
  const owned = new Map(),
    frozen = new Set(),
    marker = Buffer.from('\0BUG_RCA_INVOCATION_ID=' + invocation + '\0');
  try {
    const previous = JSON.parse(
      fs.readFileSync(path.join(dir, 'owned-processes.json'), 'utf8'),
    );
    if (Array.isArray(previous))
      for (const p of previous)
        if (Number.isSafeInteger(p.pid) && p.pid > 1 && /^\d+$/.test(p.start))
          owned.set(p.pid, p);
  } catch {}
  for (let pass = 0; pass < 8; pass++) {
    const all = fs
        .readdirSync('/proc')
        .filter((n) => /^\d+$/.test(n))
        .map((n) => stat(Number(n)))
        .filter(Boolean),
      ids = new Set(root ? [root] : []);
    for (const p of owned.values()) if (same(p)) ids.add(p.pid);
    for (const p of all)
      try {
        if (
          Buffer.concat([
            Buffer.from([0]),
            fs.readFileSync('/proc/' + p.pid + '/environ'),
          ]).includes(marker)
        )
          ids.add(p.pid);
      } catch {}
    let added = true;
    while (added) {
      added = false;
      for (const p of all)
        if (ids.has(p.ppid) && !ids.has(p.pid)) {
          ids.add(p.pid);
          added = true;
        }
    }
    let count = 0;
    for (const p of all)
      if (
        ids.has(p.pid) &&
        p.pid > 1 &&
        p.pid !== root &&
        p.pid !== process.pid &&
        same(p) &&
        (freeze
          ? !frozen.has(p.pid + ':' + p.start)
          : owned.get(p.pid)?.start !== p.start)
      ) {
        if (owned.size >= 2048) throw Error('invocation process limit');
        try {
          if (freeze) {
            process.kill(p.pid, 'SIGSTOP');
            frozen.add(p.pid + ':' + p.start);
          }
          owned.set(p.pid, p);
          count++;
        } catch (e) {
          if (e.code !== 'ESRCH') throw e;
        }
      }
    if (!count) {
      const result = [...owned.values()];
      saveOwned(dir, result);
      return result;
    }
  }
  throw Error('invocation tree did not quiesce');
}
function captureOwned(dir) {
  return collectOwned(dir, false);
}
function freezeOwned(dir) {
  return collectOwned(dir, true);
}
function reapOwned(owned) {
  if (process.platform === 'win32') {
    const { execFileSync } = require('node:child_process');
    for (const p of [...owned].reverse()) {
      if (!pidAlive(p.pid)) continue;
      try {
        execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 5000,
        });
      } catch {}
    }
    const deadline = Date.now() + 2000;
    while (owned.some((p) => pidAlive(p.pid))) {
      if (Date.now() >= deadline) throw Error('invocation children still alive');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return;
  }
  if (process.platform !== 'linux') {
    const { execFileSync } = require('node:child_process');
    for (const p of [...owned].reverse()) {
      if (!pidAlive(p.pid)) continue;
      try {
        execFileSync('pkill', ['-KILL', '-P', String(p.pid)], {
          stdio: 'ignore',
          timeout: 3000,
        });
      } catch {}
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch (e) {
        if (e.code !== 'ESRCH') throw e;
      }
    }
    const deadline = Date.now() + 1000;
    while (owned.some((p) => pidAlive(p.pid))) {
      if (Date.now() >= deadline) throw Error('invocation children still alive');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return;
  }
  for (const p of [...owned].reverse())
    if (same(p))
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch (e) {
        if (e.code !== 'ESRCH') throw e;
      }
  const deadline = Date.now() + 1000;
  while (owned.some(same)) {
    if (Date.now() >= deadline) throw Error('invocation children still alive');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}
function saveOwned(dir, owned) {
  const file = path.join(dir, 'owned-processes.json');
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(owned), { mode: 0o600 });
  fs.renameSync(temp, file);
}
function recordOwned(dir, pid) {
  if (process.platform !== 'linux') {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
    exitedPids.delete(pid);
    const owned = readTrackedNonLinux(dir);
    saveOwned(dir, [...owned.filter((item) => item.pid !== pid), { pid }]);
    return;
  }
  const identity = stat(pid);
  if (!identity) return;
  const file = path.join(dir, 'owned-processes.json');
  const owned = fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : [];
  saveOwned(dir, [...owned.filter((item) => item.pid !== pid), identity]);
}
function recordExit(pid) {
  if (process.platform !== 'linux' && Number.isSafeInteger(pid) && pid > 1)
    exitedPids.add(pid);
}
function terminateInvocation(dir) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  if (process.platform !== 'linux') {
    const children = freezeOwned(dir);
    let monitorPid = 0;
    try {
      const parsed = Number(fs.readFileSync(path.join(dir, 'monitor.pid'), 'utf8'));
      if (
        Number.isSafeInteger(parsed) &&
        parsed > 1 &&
        parsed !== process.pid &&
        pidAlive(parsed)
      )
        monitorPid = parsed;
    } catch {}
    reapOwned(monitorPid ? [{ pid: monitorPid }, ...children] : children);
    return;
  }
  const monitor = monitorIdentity(dir);
  if (monitor && same(monitor)) process.kill(monitor.pid, 'SIGSTOP');
  const children = freezeOwned(dir);
  reapOwned(monitor ? [monitor, ...children] : children);
}
module.exports = { captureOwned, freezeOwned, reapOwned, recordOwned, recordExit, terminateInvocation, monitorIdentity };
