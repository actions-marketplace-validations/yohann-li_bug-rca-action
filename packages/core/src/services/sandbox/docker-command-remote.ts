import type { SshExecResult } from './ssh-remote';

export const NAME_REGEX = /^[A-Za-z0-9._-]+$/;
export const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;

export interface DockerCommandOptions {
  stdin?: Buffer;
  timeoutMs: number;
  maxBuffer?: number;
}

export interface DockerCommandRemote {
  readonly host: string;
  readonly dockerBin: string;
  readonly isLocal?: boolean;
  selfCheck(): Promise<void>;
  exec(argv: string[], opts: DockerCommandOptions): Promise<SshExecResult>;
  execBinary(
    argv: string[],
    opts: DockerCommandOptions,
  ): Promise<{ stdout: Buffer; stderr: string }>;
}
