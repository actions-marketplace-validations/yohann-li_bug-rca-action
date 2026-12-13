import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

export const unavailable = (cause?: unknown) =>
  new Error(
    'Archive unavailable or exceeds read limits; check the path, permissions, and archive integrity.',
    {
      cause,
    },
  );

export async function checkedDirectory(parent: string, name: string) {
  const target = path.join(parent, name);
  const stat = await lstat(target);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (await realpath(target)) !== target
  )
    throw unavailable();
  return target;
}

export async function readArchiveText(file: string, maxBytes: number) {
  const before = await lstat(file);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    before.size > maxBytes ||
    (await realpath(file)) !== file
  )
    throw unavailable();
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW || 0),
  );
  try {
    const after = await handle.stat();
    if (
      !after.isFile() ||
      after.nlink !== 1 ||
      before.size !== after.size ||
      before.ino !== after.ino ||
      before.dev !== after.dev
    )
      throw unavailable();
    // A growing archive file cannot increase the size of this read.
    const bytes = Buffer.alloc(after.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    return { text: bytes.toString('utf8'), byteLength: bytes.length };
  } finally {
    await handle.close();
  }
}

export async function readArchiveJson(
  file: string,
  maxBytes = 4 * 1024 * 1024,
): Promise<unknown> {
  const { text } = await readArchiveText(file, maxBytes);
  return JSON.parse(text);
}
