import { execFile } from 'node:child_process';
import type { RcaConfigPort } from '../contracts/ports';
import {
  DEFAULT_MAX_BUFFER,
  NAME_REGEX,
  type DockerCommandOptions,
  type DockerCommandRemote,
} from './docker-command-remote';
import { SshRemoteError, type SshExecResult } from './ssh-remote';

export type { DockerCommandRemote } from './docker-command-remote';

export class LocalDockerRemote implements DockerCommandRemote {
  readonly host = 'local';
  readonly isLocal = true;
  readonly dockerBin: string;
  private checked?: Promise<void>;

  constructor(config: RcaConfigPort) {
    this.dockerBin = (
      config.get<string>('BUG_RCA_DOCKER_BIN') ?? 'docker'
    ).trim();
    if (!NAME_REGEX.test(this.dockerBin))
      throw new Error(
        'Invalid BUG_RCA_DOCKER_BIN: set a Docker executable name using letters, digits, dots, underscores or hyphens.',
      );
  }

  selfCheck(): Promise<void> {
    this.checked ??= this.exec(
      [this.dockerBin, 'version', '--format', '{{.Server.Version}}'],
      { timeoutMs: 15_000 },
    )
      .then(() => undefined)
      .catch((error: unknown) => {
        this.checked = undefined;
        throw error;
      });
    return this.checked;
  }

  async exec(
    argv: string[],
    opts: DockerCommandOptions,
  ): Promise<SshExecResult> {
    const { stdout, stderr } = await this.execBinary(argv, opts);
    return { stdout: stdout.toString('utf8'), stderr };
  }

  execBinary(
    argv: string[],
    opts: DockerCommandOptions,
  ): Promise<{ stdout: Buffer; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        argv[0],
        argv.slice(1),
        {
          timeout: opts.timeoutMs,
          maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
          windowsHide: true,
          encoding: 'buffer',
        },
        (error, stdout, rawStderr) => {
          const stderr = rawStderr.toString('utf8');
          if (!error) {
            resolve({ stdout, stderr });
            return;
          }
          const exitCode = typeof error.code === 'number' ? error.code : null;
          const fail = (kind: SshRemoteError['kind'], message: string) =>
            reject(
              new SshRemoteError(
                message,
                exitCode,
                stdout.toString('utf8'),
                stderr,
                kind,
              ),
            );
          if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
            return fail(
              'output_limit',
              'Local command exceeded its output limit. Reduce output or increase maxBuffer.',
            );
          if (error.killed || error.signal)
            return fail(
              'timeout',
              `Local command timed out or was interrupted (limit ${opts.timeoutMs} ms).`,
            );
          if (exitCode === null)
            return fail(
              'configuration',
              `Could not start ${argv[0]} (${error.code ?? 'unknown error'}). Check BUG_RCA_DOCKER_BIN and PATH.`,
            );
          return fail(
            'command',
            `Local command failed (exit ${exitCode}): ${stderr.trim().split(/\r?\n/, 1)[0] || 'no stderr'}`,
          );
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(opts.stdin);
    });
  }
}
