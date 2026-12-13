import { SshRemoteError } from './ssh-remote';

/** Only trusted metadata crosses into warnings/traces; never remote stdout/stderr. */
export class CollectionFailure extends Error {
  constructor(
    readonly operation: 'collect' | 'download' | 'deadline' | 'recover',
    readonly kind: SshRemoteError['kind'] | 'integrity' | 'unknown',
    readonly file: string | null = null,
    readonly exitCode: number | null = null,
    readonly detail: 'repository_unknown' | 'evidence_budget' | null = null,
  ) {
    super(
      `Evidence archival failed: operation=${operation}; kind=${kind}; file=${file ?? '-'}; exitCode=${exitCode ?? '-'}. ${detail === 'repository_unknown' ? 'Unable to identify the sandbox repository. ' : detail === 'evidence_budget' ? 'Evidence size exceeded the transfer budget. ' : ''}Check this run's trace and recover read-only from the preserved sandbox`,
    );
  }
}

export function collectionFailure(
  error: unknown,
  operation: CollectionFailure['operation'],
  file: string | null = null,
): CollectionFailure {
  if (error instanceof CollectionFailure) return error;
  return new CollectionFailure(
    operation,
    error instanceof SshRemoteError ? error.kind : 'unknown',
    file,
    error instanceof SshRemoteError ? error.exitCode : null,
  );
}
