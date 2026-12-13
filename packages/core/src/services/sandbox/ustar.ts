/**
 * Pack the seed bundle into a ustar archive and stream it over SSH to
 * `docker cp - <container>:/seed`. Node writes the archive directly for consistent behavior across tar implementations.
 *
 * Each entry has a 512-byte header and data padded to a 512-byte boundary. Two zero blocks end the archive.
 */

const BLOCK = 512;
/** The 11-digit octal size field holds at most 8 GiB minus one byte. */
const MAX_SIZE = 0o77777777777;
const FILE_NAME_REGEX = /^[A-Za-z0-9._-]+$/;

function writeString(
  header: Buffer,
  offset: number,
  length: number,
  value: string,
): void {
  const bytes = Buffer.from(value, 'ascii');
  if (bytes.length > length) {
    throw new Error(`tar header field is too long: ${value}`);
  }
  bytes.copy(header, offset);
}

/** Write a zero-padded octal value with a trailing NUL. */
function writeOctal(
  header: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  writeString(
    header,
    offset,
    length,
    `${value.toString(8).padStart(length - 1, '0')}\0`,
  );
}

export interface UstarFileOptions {
  /** A basename or a file directly under .rca-runner. */
  name: string;
  content: Buffer;
  /** File permissions. Defaults to 0444 (read-only). */
  mode?: number;
  /** Modification time in Unix seconds. Defaults to the current time. */
  mtimeSec?: number;
}

function fileBlocks(options: UstarFileOptions): Buffer[] {
  const { name, content } = options;
  const mode = options.mode ?? 0o444;
  const mtimeSec = options.mtimeSec ?? Math.floor(Date.now() / 1000);
  const filename = name.startsWith('.rca-runner/') ? name.slice(12) : name;
  if (
    !FILE_NAME_REGEX.test(filename) ||
    filename === '.' ||
    filename === '..' ||
    name.length > 100
  ) {
    throw new Error(
      `Invalid tar filename (${name}): only simple filenames or single-level files under .rca-runner up to 100 bytes are allowed`,
    );
  }
  if (content.length > MAX_SIZE) {
    throw new Error(
      `tar file is too large (${content.length} bytes): ustar single-file limit is 8 GiB`,
    );
  }
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new Error(`Invalid tar file mode (${mode})`);
  }

  const header = Buffer.alloc(BLOCK, 0);
  writeString(header, 0, 100, name); // name
  writeOctal(header, 100, 8, mode); // mode
  writeOctal(header, 108, 8, 1000); // UID of the container's Node.js user
  writeOctal(header, 116, 8, 1000); // gid
  writeOctal(header, 124, 12, content.length); // size
  writeOctal(header, 136, 12, mtimeSec); // mtime
  header.fill(0x20, 148, 156); // Treat the checksum field as eight spaces when computing it.
  header[156] = 0x30; // Typeflag '0' denotes a regular file.
  writeString(header, 257, 6, 'ustar\0'); // magic
  writeString(header, 263, 2, '00'); // version
  writeString(header, 265, 32, 'node'); // uname
  writeString(header, 297, 32, 'node'); // gname
  let checksum = 0;
  for (const byte of header) {
    checksum += byte;
  }
  // Checksum format is six octal digits, NUL, and space.
  writeString(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);

  const padding = (BLOCK - (content.length % BLOCK)) % BLOCK;
  return [header, content, Buffer.alloc(padding, 0)];
}

export function createUstarArchive(
  entries: readonly UstarFileOptions[],
): Buffer {
  if (new Set(entries.map(({ name }) => name)).size !== entries.length)
    throw Error('Duplicate ustar file name');
  return Buffer.concat([
    ...entries.flatMap(fileBlocks),
    Buffer.alloc(BLOCK * 2),
  ]);
}
