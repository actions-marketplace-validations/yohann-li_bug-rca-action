import type { RcaConfigPort as ConfigService } from '../contracts/ports';
import { ChildProcess, execFile, spawn } from 'node:child_process';
import { isIP } from 'node:net';
import {
  DEFAULT_MAX_BUFFER,
  NAME_REGEX,
  type DockerCommandRemote,
} from './docker-command-remote';

/**
 * Execute a command on a configured host over SSH.
 * - Quote each argument as a POSIX shell word and join them for the remote login shell.
 * - Keep pipes, redirects, and variable expansion out of the command. Pass input through SSH stdin.
 * - Place the host after -- and allow only valid host and remote Docker executable names.
 * - ssh-remote.quote.spec.ts verifies argument round trips through a real sh.
 */

const DEFAULT_MAX_ENCODED = 24576;
export const DEFAULT_SSH_BIN =
  process.platform === 'win32'
    ? `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\OpenSSH\\ssh.exe`
    : 'ssh';

/** Quote a POSIX shell word, escaping embedded single quotes. Reject NUL because shell arguments cannot carry it. */
export function shellQuote(arg: string): string {
  if (arg.includes('\0')) {
    throw new Error(
      'Remote command argument contains a NUL byte: shell arguments cannot represent NUL; check caller arguments',
    );
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Join the command and its arguments as quoted shell words without expansion. */
export function buildRemoteCommand(argv: string[]): string {
  if (argv.length === 0) {
    throw new Error(
      'Remote command is empty: pass at least the executable name',
    );
  }
  return argv.map(shellQuote).join(' ');
}

/** Only base64 travels through Windows argv/MSYS and the login shell; stdin remains untouched. */
export function encodeRemoteCommand(
  argv: string[],
  maxEncoded = DEFAULT_MAX_ENCODED,
): string {
  const encoded = Buffer.from(buildRemoteCommand(argv), 'utf8').toString(
    'base64',
  );
  if (encoded.length > maxEncoded) {
    throw new Error(
      `Encoded remote command is too long (${encoded.length} > ${maxEncoded}): pass large payloads via stdin instead of changing SSH_BIN`,
    );
  }
  return `sh -c "$(printf %s ${encoded} | base64 -d)"`;
}

export interface SshExecResult {
  stdout: string;
  stderr: string;
}

/** Carry stderr and the exit code so callers can recognize errors such as No such container. */
export class SshRemoteError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stdout: string,
    readonly stderr: string,
    readonly kind:
      'command' | 'transport' | 'timeout' | 'configuration' | 'output_limit',
  ) {
    super(message);
    this.name = 'SshRemoteError';
  }
}

export interface TunnelExit {
  code: number | null;
  signal: string | null;
  stderr: string;
}

/** An SSH local forward ends when the remote docker wait command observes the container exit or removal. */
export interface Tunnel {
  readonly localPort: number;
  /** Resolves when the process exits, including after termination. */
  readonly exited: Promise<TunnelExit>;
  isAlive(): boolean;
  /** Stop the process. Returns immediately if it already exited. */
  close(): Promise<void>;
}

function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.replace(/\r$/, '').trim())
      .find(Boolean) ?? ''
  );
}

export class SshRemote implements DockerCommandRemote {
  readonly host: string;
  readonly sshBin: string;
  readonly dockerBin: string;
  private readonly maxEncoded: number;
  private checked?: Promise<void>;

  constructor(configService: ConfigService) {
    this.host = configService.get<string>('BUG_RCA_DOCKER_HOST')?.trim() ?? '';
    this.sshBin = (
      configService.get<string>('BUG_RCA_SSH_BIN') ?? DEFAULT_SSH_BIN
    ).trim();
    const limit = Number(
      configService.get<string>('BUG_RCA_SSH_MAX_ENCODED') ??
        DEFAULT_MAX_ENCODED,
    );
    if (
      !Number.isInteger(limit) ||
      limit < 1024 ||
      limit > DEFAULT_MAX_ENCODED
    ) {
      throw new Error(
        'Invalid BUG_RCA_SSH_MAX_ENCODED: specify an integer between 1024 and 24576',
      );
    }
    this.maxEncoded = limit;
    if (
      process.platform === 'win32' &&
      /(?:^|[\\/])(?:git|msys\d*|mingw\d*)(?:[\\/]|$)/i.test(this.sshBin)
    ) {
      throw new Error(
        'BUG_RCA_SSH_BIN points to Git/MSYS ssh: use Windows System32/OpenSSH/ssh.exe to avoid argument rewriting',
      );
    }
    this.dockerBin = (
      configService.get<string>('BUG_RCA_DOCKER_BIN') ?? 'docker'
    ).trim();
    if (!NAME_REGEX.test(this.host)) {
      throw new Error(
        `Invalid BUG_RCA_DOCKER_HOST (${this.host}): only letters, digits, dots, underscores, and hyphens are allowed; specify a host alias from ~/.ssh/config`,
      );
    }
    if (!NAME_REGEX.test(this.dockerBin)) {
      throw new Error(
        `Invalid BUG_RCA_DOCKER_BIN (${this.dockerBin}): only letters, digits, dots, underscores, and hyphens are allowed; specify the remote docker binary name`,
      );
    }
    if (!this.sshBin) {
      throw new Error(
        'BUG_RCA_SSH_BIN is empty: specify the local ssh binary path (for example ssh or C:\\Windows\\System32\\OpenSSH\\ssh.exe)',
      );
    }
  }

  /** Run once before provisioning; failed checks are retryable after network repair. */
  async selfCheck(): Promise<void> {
    this.checked ??= (async () => {
      const args = [
        '',
        '\'"\\\\',
        '中文\n\r\t',
        '$(id);`id`',
        '--',
        '$HOME',
        '*!',
      ];
      const result = await this.exec(['printf', '%s\\0', ...args], {
        timeoutMs: 15000,
      });
      if (result.stdout !== args.map((arg) => `${arg}\0`).join('')) {
        throw new Error(
          'SSH argument round-trip self-check mismatch: use Windows OpenSSH, check the remote shell, and retry',
        );
      }
    })().catch((error: unknown) => {
      this.checked = undefined;
      throw error;
    });
    return this.checked;
  }

  /** Shared SSH arguments for noninteractive mode and a ten-second connection timeout. Host follows --. */
  sshArgs(remoteCommand: string, extra: string[] = []): string[] {
    return [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      ...extra,
      '--',
      this.host,
      remoteCommand,
    ];
  }

  /** Execute remote arguments without shell expansion. Optional stdin can carry a tar stream or env file. */
  exec(
    argv: string[],
    opts: { stdin?: Buffer; timeoutMs: number; maxBuffer?: number },
  ): Promise<SshExecResult> {
    return this.execRaw(argv, opts).then(({ stdout, stderr }) => ({
      stdout: stdout.toString('utf8'),
      stderr: stderr.toString('utf8'),
    }));
  }

  execBinary(
    argv: string[],
    opts: { stdin?: Buffer; timeoutMs: number; maxBuffer?: number },
  ): Promise<{ stdout: Buffer; stderr: string }> {
    return this.execRaw(argv, opts).then(({ stdout, stderr }) => ({
      stdout,
      stderr: stderr.toString('utf8'),
    }));
  }

  private execRaw(
    argv: string[],
    opts: { stdin?: Buffer; timeoutMs: number; maxBuffer?: number },
  ): Promise<{ stdout: Buffer; stderr: Buffer }> {
    const command = encodeRemoteCommand(argv, this.maxEncoded);
    const label = argv.slice(0, 2).join(' ');
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.sshBin,
        this.sshArgs(command),
        {
          timeout: opts.timeoutMs,
          maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
          windowsHide: true,
          encoding: 'buffer',
        },
        (error, rawStdout, rawStderr) => {
          if (!error) {
            resolve({ stdout: rawStdout, stderr: rawStderr });
            return;
          }
          const stdout = rawStdout.toString('utf8');
          const stderr = rawStderr.toString('utf8');
          const exitCode = typeof error.code === 'number' ? error.code : null;
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(
              new SshRemoteError(
                `Remote command output exceeded buffer limit (${label}): reduce output or increase maxBuffer and retry`,
                exitCode,
                stdout,
                stderr,
                'output_limit',
              ),
            );
            return;
          }
          if (error.killed || error.signal) {
            reject(
              new SshRemoteError(
                `Remote command timed out or was interrupted (${label}, ${opts.timeoutMs}ms): check network connectivity and load on ${this.host}, then retry`,
                exitCode,
                stdout,
                stderr,
                'timeout',
              ),
            );
            return;
          }
          if (exitCode === 255) {
            reject(
              new SshRemoteError(
                `SSH connection to ${this.host} failed (${firstLine(stderr) || error.message}): verify passwordless ssh ${this.host} access and network reachability, then retry`,
                exitCode,
                stdout,
                stderr,
                !/permission denied|host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|bad configuration|could not resolve hostname/i.test(
                  stderr,
                ) &&
                  /connection (?:reset|timed out|closed|refused)|operation timed out|no route to host|network is unreachable|broken pipe|server .*not responding/i.test(
                    stderr,
                  )
                  ? 'transport'
                  : 'configuration',
              ),
            );
            return;
          }
          if (exitCode === null) {
            reject(
              new SshRemoteError(
                `Failed to start local ssh executable (${this.sshBin}: ${error.message}): check BUG_RCA_SSH_BIN`,
                exitCode,
                stdout,
                stderr,
                'configuration',
              ),
            );
            return;
          }
          reject(
            new SshRemoteError(
              `Remote command failed (${label}, exit code ${exitCode}): ${firstLine(stderr) || 'no stderr output'}; check the remote command and resource state, then retry`,
              exitCode,
              stdout,
              stderr,
              'command',
            ),
          );
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(opts.stdin ?? undefined);
    });
  }

  /**
   * Forward loopback at localPort to the remote host and port on bug-rca-net.
   * The remote docker wait command ties the tunnel to the container lifetime.
   */
  openTunnel(params: {
    localPort: number;
    remoteHost: string;
    remotePort: number;
    waitContainer: string;
  }): Tunnel {
    const { localPort, remoteHost, remotePort, waitContainer } = params;
    if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
      throw new Error(
        `Invalid local tunnel port (${localPort}): expected an integer from 1 to 65535`,
      );
    }
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw new Error(
        `Invalid remote tunnel port (${remotePort}): expected an integer from 1 to 65535`,
      );
    }
    if (isIP(remoteHost) !== 4) {
      throw new Error(
        `Invalid tunnel destination (${remoteHost}): expected the container IPv4 address on bug-rca-net`,
      );
    }
    if (!NAME_REGEX.test(waitContainer)) {
      throw new Error(
        `Invalid container name bound to tunnel (${waitContainer})`,
      );
    }
    const child: ChildProcess = spawn(
      this.sshBin,
      this.sshArgs(
        encodeRemoteCommand(
          [this.dockerBin, 'wait', waitContainer],
          this.maxEncoded,
        ),
        [
          '-o',
          'ExitOnForwardFailure=yes',
          '-o',
          'ServerAliveInterval=15',
          '-o',
          'ServerAliveCountMax=3',
          '-L',
          `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`,
        ],
      ),
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    let alive = true;
    const exited = new Promise<TunnelExit>((resolve) => {
      const finish = (code: number | null, signal: string | null) => {
        if (!alive) {
          return;
        }
        alive = false;
        resolve({ code, signal, stderr });
      };
      child.once('exit', (code, signal) => finish(code, signal));
      child.once('error', (error) => {
        stderr = `${stderr}${error.message}`;
        finish(null, null);
      });
    });
    return {
      localPort,
      exited,
      isAlive: () => alive,
      close: async () => {
        if (alive) {
          child.kill();
        }
        await exited;
      },
    };
  }
}
