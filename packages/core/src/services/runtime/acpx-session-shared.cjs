const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const repoKey = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const sha = /^[a-f0-9]{64}$/;
const maxReport = 200_000;

const object = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const bounded = (value, max) =>
  typeof value === 'string' && value.length <= max && !!value.trim();
const matches = (pattern, value) =>
  typeof value === 'string' && pattern.test(value);
const keys = (value, allowed) =>
  object(value) && Object.keys(value).every((key) => allowed.includes(key));
const integer = (value, min, max) =>
  Number.isSafeInteger(value) && value >= min && value <= max;
const array = (value, min, max, check) =>
  Array.isArray(value) &&
  value.length >= min &&
  value.length <= max &&
  value.every(check);
const digest = (value) => createHash('sha256').update(value).digest('hex');
const hashJson = (value) => digest(JSON.stringify(value));
const filePath = (value) =>
  matches(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/, value) &&
  value.split('/').every((part) => part !== '.' && part !== '..');
const iso = () => new Date().toISOString();

class RunFailure extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const transientRenameErrors = new Set(['EPERM', 'EBUSY', 'EACCES']);
const wait = (milliseconds) =>
  Atomics.wait(
    new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
    0,
    0,
    milliseconds,
  );

function atomic(file, data, deps = {}) {
  const fileSystem = deps.fs ?? fs;
  const sleep = deps.wait ?? wait;
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fileSystem.writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 });
    for (let attempt = 0; ; attempt++) {
      try {
        fileSystem.renameSync(temporary, file);
        return;
      } catch (error) {
        if (
          !transientRenameErrors.has(error?.code) ||
          attempt + 1 >= 8
        )
          throw error;
        sleep(Math.min(10 * 2 ** attempt, 80));
      }
    }
  } catch (error) {
    try {
      fileSystem.rmSync(temporary, { force: true });
    } catch {}
    throw error;
  }
}

module.exports = {
  uuid,
  repoKey,
  sha,
  maxReport,
  object,
  bounded,
  matches,
  keys,
  integer,
  array,
  digest,
  hashJson,
  filePath,
  iso,
  RunFailure,
  atomic,
};
