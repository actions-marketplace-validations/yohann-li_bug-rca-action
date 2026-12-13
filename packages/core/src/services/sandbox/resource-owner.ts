import type { RcaConfigPort as ConfigService } from '../contracts/ports';
import { createHash } from 'node:crypto';

export const BUG_RCA_OWNER_LABEL = 'devops.bug-rca.owner';

/** Stable across restarts, isolated across local workspace roots. */
export function resolveBugRcaResourceOwner(
  config: Pick<ConfigService, 'get'>,
  workspaceRoot: string,
): string {
  const explicit = config.get<string>('BUG_RCA_RESOURCE_OWNER')?.trim();
  if (explicit) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(explicit))
      throw new TypeError(
        'Invalid RCA resource owner configuration: set BUG_RCA_RESOURCE_OWNER to 1–64 alphanumeric, underscore, or hyphen characters starting with a letter or digit',
      );
    return explicit;
  }
  return `rca-${createHash('sha256')
    .update(workspaceRoot)
    .digest('hex')
    .slice(0, 24)}`;
}
