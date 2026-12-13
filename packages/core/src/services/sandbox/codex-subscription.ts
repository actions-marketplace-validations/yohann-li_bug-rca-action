import type { DockerCommandRemote } from './docker-command-remote';
import type { CodexSubscription } from '../analysis/runtime.types';
import { currentBugRcaTrace } from '../diagnostics/trace';
import { dockerRunnerDirectory } from './runtime-assets';

export const codexHome = '/run/bug-rca-codex';

// This configuration is shared by the probe, app-server and execution checks.
// The app-server bridge leaves process permissions to this profile.
const config = (repoKey: string) => `cli_auth_credentials_store = "file"
approval_policy = "never"
default_permissions = "rca-workspace"
web_search = "disabled"

[shell_environment_policy]
inherit = "none"

[permissions.rca-workspace.filesystem]
":root" = "deny"
":minimal" = "read"
"/opt/rca/acpx" = "read"
"/workspace" = "read"
"/workspace/${repoKey}" = "write"
"/workspace/${repoKey}/.git" = "read"
"/workspace/.rca/evidence" = "write"
"/tmp" = "write"
"/run" = "deny"
"/proc" = "deny"

[permissions.rca-workspace.network]
enabled = false
`;

export async function seedCodex(
  remote: DockerCommandRemote,
  sandboxId: string,
  repoKey: string,
  subscription: CodexSubscription,
  onImported: () => void,
  model?: string,
): Promise<void> {
  const run = (argv: string[], opts: { stdin?: Buffer; timeoutMs: number }) =>
    remote.exec([remote.dockerBin, 'exec', ...argv], opts);
  // Keep this home in a private tmpfs, outside collected evidence and the Git bundle.
  // Verify isolation with an ordinary file before importing credentials.
  for (const [file, bytes] of [
    ['guard', 'private'],
    ['config.toml', config(repoKey)],
  ]) {
    await run(
      [
        '-i',
        sandboxId,
        '/bin/sh',
        '-ec',
        'umask 077; cat > "$1"',
        'sh',
        `${codexHome}/${file}`,
      ],
      {
        stdin: Buffer.from(bytes),
        timeoutMs: 15_000,
      },
    );
  }
  await run(
    [
      sandboxId,
      '/usr/local/bin/codex',
      'sandbox',
      '--',
      '/bin/sh',
      '-ec',
      'test -d "$1" || exit 81; if cat /run/bug-rca-codex/guard >/dev/null 2>&1; then exit 82; fi; if ( : > /workspace/.rca/runtime/.subscription-guard ) 2>/dev/null; then exit 83; fi',
      'sh',
      `/workspace/${repoKey}`,
    ],
    { timeoutMs: 15_000 },
  ).catch((error: unknown) => {
    const failure = error as { stderr?: string; exitCode?: number };
    const stderr = failure.stderr ?? '';
    const guard = new Map([
      [81, 'workspace-unavailable'],
      [82, 'credential-readable'],
      [83, 'runtime-writable'],
    ]);
    const kind = /unexpected argument|unknown option/.test(stderr)
      ? 'unsupported-option'
      : /Permission denied|Operation not permitted|bwrap:.*namespace/i.test(
            stderr,
          )
        ? 'namespace-denied'
        : /invalid.*(?:config|permission)|failed to load config/i.test(stderr)
          ? 'invalid-configuration'
          : (guard.get(failure.exitCode ?? 0) ?? 'guard-failed');
    currentBugRcaTrace()?.event('sandbox.start.failed', {
      operation: 'codex.subscription-policy',
      kind,
    });
    // This command runs before any Codex login is mounted. Its bounded stderr
    // helps distinguish host sandbox errors from credential rejection.
    if (stderr.trim())
      console.warn(
        'Codex pre-auth isolation probe: ' +
          stderr.replace(/\s+/g, ' ').trim().slice(0, 400),
      );
    throw error;
  });
  await run(
    [
      '-i',
      sandboxId,
      '/bin/sh',
      '-ec',
      'umask 077; cat > "$CODEX_HOME/auth.json"',
    ],
    {
      stdin: Buffer.from(subscription.auth),
      timeoutMs: 15_000,
    },
  );
  onImported();
  try {
    await run(
      [
        '-w',
        codexHome,
        sandboxId,
        '/usr/local/bin/codex',
        'exec',
        '--skip-git-repo-check',
        '--ephemeral',
        ...(model ? ['--model', model] : []),
        'Reply with the single word OK. Do not use tools.',
      ],
      { timeoutMs: 120_000 },
    );
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    const login =
      /\b401\b|refresh token|authentication required|not logged in/i.test(
        stderr,
      );
    if (login) {
      subscription.rejectAuth();
    }
    throw Error(
      'Codex subscription verification failed. Check workspace model access, or sign in again if Codex rejected the login.',
    );
  }
  console.log('Codex CLI subscription request completed.');
  // All ACP sessions share one AuthManager. The listener is confined to the
  // Docker network namespace and uses a capability stored outside tool roots.
  await run(
    [
      '-d',
      '-w',
      codexHome,
      sandboxId,
      '/bin/sh',
      '-ec',
      'umask 077; /usr/local/bin/node -p \'require("node:crypto").randomBytes(32).toString("hex")\' > "$CODEX_HOME/app-server-token"; echo "$$" > "$CODEX_HOME/app-server.pid"; exec /usr/local/bin/codex app-server --listen ws://127.0.0.1:47302 --ws-auth capability-token --ws-token-file "$CODEX_HOME/app-server-token" > "$CODEX_HOME/app-server.log" 2>&1',
    ],
    { timeoutMs: 15_000 },
  );
  await run(
    [
      sandboxId,
      '/bin/sh',
      '-ec',
      'for i in $(seq 1 100); do if nc -z 127.0.0.1 47302; then exit 0; fi; sleep 0.1; done; if grep -q "unexpected argument" "$CODEX_HOME/app-server.log"; then echo APP_SERVER_OPTION_UNSUPPORTED >&2; fi; exit 1',
    ],
    { timeoutMs: 15_000 },
  ).catch((error: unknown) => {
    if (
      (error as { stderr?: string }).stderr?.includes(
        'APP_SERVER_OPTION_UNSUPPORTED',
      )
    )
      console.warn(
        'Installed Codex CLI does not support the authenticated app-server listener.',
      );
    throw error;
  });
  let refresh = false;
  try {
    const { last_refresh: lastRefresh } = JSON.parse(subscription.auth) as {
      last_refresh: string;
    };
    refresh = Date.now() - Date.parse(lastRefresh) > 8 * 24 * 60 * 60_000;
  } catch {
    // The CLI reports invalid login state during the account probe.
  }
  await run(
    [
      sandboxId,
      '/usr/local/bin/node',
      `${dockerRunnerDirectory}/codex-app-server-bridge.cjs`,
      '--probe',
      ...(refresh ? ['refresh'] : []),
    ],
    {
      timeoutMs: 45_000,
    },
  ).catch((error: unknown) => {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    const code =
      /Codex app-server bridge (HTTP \d{3}|[A-Z0-9_]+|websocket)/.exec(
        stderr,
      )?.[1];
    if (code) console.warn(`Codex app-server connection check: ${code}`);
    throw error;
  });
  console.log('Codex app-server confirmed its managed ChatGPT account.');
}
