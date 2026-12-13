import {
  BUG_RCA_OWNER_LABEL,
  resolveBugRcaResourceOwner,
} from './resource-owner';
import type { RcaConfigPort as ConfigService } from '../contracts/ports';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  rmdir,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { freemem } from 'node:os';
import path from 'node:path';
import { bugRcaSpan, currentBugRcaTrace } from '../diagnostics/trace';
import type { AnalysisRepository } from '../analysis/analysis.types';
import type { RcaGitPort as GitCodeService } from '../contracts/ports';
import {
  GIT_LOG_TIMEOUT_MS,
  execGit,
  gitFailureKind,
  summarizeGitError,
} from '../../adapters/git-code.service';
import {
  type CodexSubscription,
  SandboxArtifacts,
  SandboxCollectLimits,
  SandboxCreateRequest,
  SandboxHandle,
  SandboxRunner,
  SandboxSetupReport,
  SandboxState,
} from '../analysis/runtime.types';
import { SshRemoteError } from './ssh-remote';
import type { DockerCommandRemote } from './docker-command-remote';
import {
  codexEffort,
  providerSettings,
  validateProviderUrl,
} from '../runtime/provider-config.cjs';
import { createUstarArchive } from './ustar';
import { dockerRunnerDirectory, loadRuntimeAssets } from './runtime-assets';
import {
  createDockerRunnerInvoker,
  probeRunner,
  RunnerStartupError,
} from './sandbox-transport';
import { CollectionFailure, collectionFailure } from './collection-failure';
import {
  evidenceName,
  evidenceMime,
  evidenceOrder,
  frontendStateOf,
  frontendWarnings,
} from './sandbox-artifacts';
import { codexHome, seedCodex } from './codex-subscription';

/**
 * Manage sandbox containers through SSH or the local Docker CLI.
 * - Manage only resources with the bug-rca- prefix and the devops.bug-rca.role=sandbox label. Never prune.
 * - Pass credentials through the env file and keep them out of process arguments.
 * - Default memory is 8 GiB for the sandbox and 64 MiB for the helper. Equal memory and swap limits disable swap.
 * - The ACP controller uses docker exec stdin and stdout without publishing an AI service port or tunnel.
 */

export const SANDBOX_NAME_PREFIX = 'bug-rca-';
export const SANDBOX_MEMORY = '8g';
export const HELPER_MEMORY = '64m';
const SANDBOX_MEMORY_GB = 8;
const MIN_AVAILABLE_MEMORY_GB = 5;
const LABEL_ROOT = 'devops.bug-rca=1';
const LABEL_ROLE = 'devops.bug-rca.role=sandbox';
const LABEL_ANALYSIS_KEY = 'devops.bug-rca.analysis-id';
const WORKSPACE_DIR = '/workspace';
const ANALYSIS_ID_REGEX = /^[A-Za-z0-9-]{1,64}$/;
const SHA_REGEX = /^[0-9a-f]{40}$/;
const DEFAULT_TIMEOUT_MS = 60_000;
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
const BUNDLE_TIMEOUT_MS = 10 * 60_000;

interface SandboxState$ {
  repoKeys: string[];
  hasCodexAuth?: boolean;
}

export class SandboxError extends Error {}

// Record the failing operation before create() starts cleanup. Command output
// may contain credentials, paths or repository content; persist metadata only.
async function startupStep<T>(
  operation: string,
  work: () => T | Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const remote = error instanceof SshRemoteError ? error : null;
    let kind =
      remote?.kind ??
      (typeof code === 'string' &&
      [
        'EACCES',
        'EPERM',
        'ENOENT',
        'ENOSPC',
        'ETIMEDOUT',
        'ECONNRESET',
        'ENAMETOOLONG',
      ].includes(code)
        ? code
        : typeof code === 'number'
          ? 'command'
          : 'unknown');
    if (kind === 'unknown' && operation.startsWith('git.'))
      kind = gitFailureKind(error);
    if (operation === 'docker.create' && remote) {
      if (
        /\/dev\/stdin.*no such device|no such device.*\/dev\/stdin/i.test(
          remote.stderr,
        )
      )
        kind = 'stdin-device';
      else if (/cpus.*(?:range|available)|requested.*cpus/i.test(remote.stderr))
        kind = 'cpu-limit';
      else if (/memory.*(?:limit|available)/i.test(remote.stderr))
        kind = 'memory-limit';
      else if (/apparmor|seccomp/i.test(remote.stderr))
        kind = 'container-security';
      else if (/tmpfs|invalid mount|invalid option/i.test(remote.stderr))
        kind = 'container-mount';
    }
    currentBugRcaTrace()?.event('sandbox.start.failed', {
      operation,
      kind,
      exitCode: remote?.exitCode ?? (typeof code === 'number' ? code : null),
    });
    throw error;
  }
}

function sandboxName(analysisId: string): string {
  return `${SANDBOX_NAME_PREFIX}${analysisId}`;
}

function analysisIdOf(sandboxId: string): string {
  const analysisId = sandboxId.startsWith(SANDBOX_NAME_PREFIX)
    ? sandboxId.slice(SANDBOX_NAME_PREFIX.length)
    : '';
  if (!ANALYSIS_ID_REGEX.test(analysisId)) {
    throw new SandboxError(
      `Invalid sandboxId (${sandboxId}): expected bug-rca-<analysisId>; check the caller sandboxId`,
    );
  }
  return analysisId;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Treat Docker's No such container and No such volume errors as successful deletion. */
function isNoSuchError(error: unknown): boolean {
  if (!(error instanceof SshRemoteError)) {
    return false;
  }
  const lines = error.stderr
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.length > 0 &&
    lines.every((line) => /No such (container|volume)/i.test(line))
  );
}

/** Docker ps and volume ls with --format {{json .}} emit one JSON object per line. */
export function parseDfAvailableGb(stdout: string): number | null {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)[1];
  const available = Number(line?.split(/\s+/)[3]);
  return Number.isFinite(available) ? available / 1024 / 1024 : null;
}

/** Convert MemAvailable in /proc/meminfo from kB to GiB. */
export function parseMemAvailableGb(stdout: string): number | null {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(stdout);
  return match ? Number(match[1]) / 1024 / 1024 : null;
}

function formatGb(value: number): string {
  return value.toFixed(1);
}

export class DockerSandboxRunner implements SandboxRunner {
  private readonly sandboxes = new Map<string, SandboxState$>();
  /** Readiness polling interval. Tests can override it. */
  protected pollIntervalMs = 2_000;

  constructor(
    private readonly config: ConfigService,
    private readonly gitCode: GitCodeService,
    private readonly remote: DockerCommandRemote,
    private readonly codexSubscription?: CodexSubscription,
  ) {}

  private get image(): string {
    return (
      this.config.get<string>('BUG_RCA_ACPX_IMAGE')?.trim() ||
      'bug-rca-sandbox:acpx'
    );
  }

  private get network(): string {
    return (
      this.config.get<string>('BUG_RCA_SANDBOX_NETWORK')?.trim() || 'bridge'
    );
  }

  private get workspaceRoot(): string {
    return path.resolve(
      this.config.get<string>('BUG_RCA_WORKSPACE_DIR')?.trim() ||
        path.join(process.cwd(), 'rca-workspaces'),
    );
  }

  private numberConfig(key: string, fallback: number): number {
    const raw = Number(this.config.get<string>(key));
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
  }

  private docker(
    args: string[],
    opts: { stdin?: Buffer; timeoutMs?: number; maxBuffer?: number } = {},
  ) {
    const operation = [
      'exec',
      'create',
      'run',
      'start',
      'inspect',
      'ps',
      'volume',
      'rm',
    ].includes(args[0])
      ? args[0]
      : 'other';
    return bugRcaSpan(`sandbox.docker.${operation}`, () =>
      this.remote.exec([this.remote.dockerBin, ...args], {
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        stdin: opts.stdin,
        maxBuffer: opts.maxBuffer,
      }),
    );
  }

  private labelArgs(analysisId: string): string[] {
    return [
      '--label',
      LABEL_ROOT,
      '--label',
      LABEL_ROLE,
      '--label',
      `${LABEL_ANALYSIS_KEY}=${analysisId}`,
      '--label',
      `${BUG_RCA_OWNER_LABEL}=${resolveBugRcaResourceOwner(this.config, this.workspaceRoot)}`,
    ];
  }

  async create(request: SandboxCreateRequest): Promise<SandboxHandle> {
    const { analysisId } = request;
    if (!ANALYSIS_ID_REGEX.test(analysisId)) {
      throw new SandboxError(
        `Invalid analysisId (${analysisId}): only letters, digits, and hyphens are allowed; check caller input`,
      );
    }
    const { repository } = request;
    const { repoKey, baseSha } = repository;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(repoKey)) {
      throw new SandboxError(
        'Invalid repository key: use letters, digits, underscores, or hyphens',
      );
    }
    if (!SHA_REGEX.test(baseSha)) {
      throw new SandboxError(
        `Invalid baseSha (${baseSha}): expected a 40-character lowercase hexadecimal SHA`,
      );
    }
    const ttlSec = Math.ceil(request.ttlMs / 1000);
    if (!Number.isFinite(ttlSec) || ttlSec < 60) {
      throw new SandboxError(
        `Invalid sandbox TTL (${request.ttlMs}ms): must be at least 60 seconds`,
      );
    }
    // Resolve credentials before creating resources so missing credentials leave nothing to clean up.
    const llmEnv = await startupStep('configuration', () => {
      resolveBugRcaResourceOwner(this.config, this.workspaceRoot);
      return this.collectLlmEnv();
    });
    const createArgs = await startupStep('configuration.resources', () =>
      this.sandboxCreateArgs(analysisId),
    );
    const sandboxId = sandboxName(analysisId);

    await startupStep(
      this.remote.isLocal ? 'docker.selfCheck' : 'ssh.selfCheck',
      () => this.remote.selfCheck(),
    );
    await startupStep('capacity', () => this.assertRemoteCapacity());

    try {
      const bundle = await this.prepareBundle(analysisId, repository);
      const envFile = await startupStep('configuration.envFile', () =>
        this.buildEnvFile(
          { repoKey, baseSha, seedSha256: bundle.sha256, ttlSec },
          llmEnv,
        ),
      );
      await startupStep('docker.volume.create', () =>
        this.createVolumes(analysisId),
      );
      await startupStep('docker.volume.initialize', () =>
        this.initializeWorkspaceVolume(analysisId),
      );
      await startupStep('seed.upload', () =>
        this.uploadSeed(analysisId, repoKey, bundle.content),
      );
      await startupStep('docker.create', () =>
        this.createContainer(analysisId, createArgs, envFile),
      );
      await startupStep('docker.start', () =>
        this.docker(['start', sandboxId]),
      );
      const state: SandboxState$ = { repoKeys: [repoKey] };
      this.sandboxes.set(sandboxId, state);
      const setup = await startupStep('readiness', async () => {
        const ready = await this.waitReady(sandboxId);
        if (
          ready.repos.length !== 1 ||
          ready.repos[0]?.repoKey !== repoKey ||
          ready.repos[0]?.headSha !== baseSha
        )
          throw new SandboxError(
            'Sandbox source revision does not match this analysis: check setup.json and the pinned commit',
          );
        return ready;
      });
      if (this.codexSubscription) {
        await startupStep('codex.subscription', () =>
          seedCodex(
            this.remote,
            sandboxId,
            repoKey,
            this.codexSubscription!,
            () => {
              state.hasCodexAuth = true;
            },
            this.config.get<string>('BUG_RCA_OPENAI_MODEL'),
          ),
        ).catch(() => {
          throw new SandboxError(
            'Codex subscription verification failed. Check model access or sign in again through the setup wizard.',
          );
        });
      }
      return { sandboxId, workspaceDir: WORKSPACE_DIR, setup };
    } catch (error) {
      await this.destroy(sandboxId).catch(() =>
        console.warn(
          `Cleanup after sandbox ${sandboxId} creation failure also failed; inspect containers and volumes for this run`,
        ),
      );
      if (
        error instanceof SandboxError ||
        error instanceof RunnerStartupError
      ) {
        throw error;
      }
      throw new SandboxError(
        `Sandbox creation failed (${error instanceof Error ? error.message : String(error)}): check this run trace and resource state, then retry`,
      );
    }
  }

  private async assertRemoteCapacity(): Promise<void> {
    const minFreeGb = this.numberConfig('BUG_RCA_MIN_FREE_GB', 10);
    if (this.remote.isLocal) return this.assertLocalCapacity(minFreeGb);
    const df = await this.remote.exec(['df', '-P', '/var/lib/docker'], {
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    const freeGb = parseDfAvailableGb(df.stdout);
    if (freeGb == null) {
      throw new SandboxError(
        `Remote Docker host disk preflight failed: could not parse df output (${df.stdout.slice(0, 120)}). Verify /var/lib/docker exists on the host and retry`,
      );
    }
    if (freeGb < minFreeGb) {
      throw new SandboxError(
        `Insufficient disk space on remote Docker host: /var/lib/docker has ${formatGb(freeGb)}G available, requires at least ${minFreeGb}G. Clean up old bug-rca images or volumes only and retry`,
      );
    }
    const meminfo = await this.remote.exec(['cat', '/proc/meminfo'], {
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    const availableGb = parseMemAvailableGb(meminfo.stdout);
    // Startup admission is independent of the unchanged 8GiB sandbox cap.
    // The historical margin env key is intentionally ignored (including value 2).
    const requiredGb = MIN_AVAILABLE_MEMORY_GB;
    if (availableGb == null) {
      throw new SandboxError(
        'Remote Docker host memory preflight failed: could not parse MemAvailable from /proc/meminfo. Verify kernel support and retry',
      );
    }
    if (availableGb < requiredGb) {
      throw new SandboxError(
        `Insufficient available memory on remote Docker host: MemAvailable=${formatGb(availableGb)}G, requires at least ${requiredGb}G (sandbox cap ${SANDBOX_MEMORY_GB}G). Retry later or free memory on the host`,
      );
    }
  }

  private async assertLocalCapacity(minFreeGb: number): Promise<void> {
    const { stdout } = await this.docker([
      'info',
      '--format',
      '{{.DockerRootDir}}',
    ]);
    const dockerRoot = stdout.trim();
    let stats =
      dockerRoot && path.isAbsolute(dockerRoot)
        ? await statfs(dockerRoot).catch((error: NodeJS.ErrnoException) => {
            if (
              ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(
                error.code ?? '',
              )
            )
              return undefined;
            throw error;
          })
        : undefined;
    if (!stats) {
      await mkdir(this.workspaceRoot, { recursive: true, mode: 0o700 });
      stats = await statfs(this.workspaceRoot);
    }
    const freeGb = (stats.bavail * stats.bsize) / 1024 ** 3;
    if (freeGb < minFreeGb)
      throw new SandboxError(
        `Local Docker disk has ${formatGb(freeGb)} GiB available and requires ${minFreeGb} GiB. Free disk space or adjust BUG_RCA_MIN_FREE_GB.`,
      );

    const meminfo =
      process.platform === 'linux'
        ? await readFile('/proc/meminfo', 'utf8').catch(() => '')
        : '';
    const availableGb = parseMemAvailableGb(meminfo) ?? freemem() / 1024 ** 3;
    if (availableGb < MIN_AVAILABLE_MEMORY_GB)
      throw new SandboxError(
        `Local Docker requires ${MIN_AVAILABLE_MEMORY_GB} GiB of available host memory (found ${formatGb(availableGb)} GiB). Free memory and retry.`,
      );
  }

  /** Build and verify a local isolated copy, then bundle only the objects reachable from rca-base. */
  private async prepareBundle(
    analysisId: string,
    repo: AnalysisRepository,
  ): Promise<{ content: Buffer; sha256: string }> {
    const { repoKey, baseSha } = repo;
    const workDir = path.join(this.workspaceRoot, analysisId);
    const seedDir = path.join(workDir, 'seed', repoKey);
    const bundlePath = path.join(workDir, `${repoKey}.bundle`);
    await startupStep('seed.mkdir', () => mkdir(workDir, { recursive: true }));
    const { repoDir } = await startupStep('git.fetchBranch', () =>
      this.gitCode.fetchBranch(repo.gitUrl, repo.branch, baseSha),
    );
    await startupStep('git.createIsolatedClone', () =>
      this.gitCode.createIsolatedClone({
        repoDir,
        branch: repo.branch,
        baseSha,
        targetDir: seedDir,
      }),
    );
    try {
      await startupStep('git.bundle.create', () =>
        execGit(['bundle', 'create', bundlePath, 'rca-base'], {
          cwd: seedDir,
          timeout: BUNDLE_TIMEOUT_MS,
        }),
      );
      await startupStep('git.bundle.verify', async () => {
        const { stdout } = await execGit(['bundle', 'list-heads', bundlePath], {
          cwd: seedDir,
          timeout: GIT_LOG_TIMEOUT_MS,
        });
        if (stdout.trim() !== `${baseSha} refs/heads/rca-base`) {
          throw new SandboxError(
            `Seed bundle ref does not match baseSha (${stdout.trim().slice(0, 120)}): aborted; check the isolated clone and retry`,
          );
        }
      });
    } catch (error) {
      if (error instanceof SandboxError) {
        throw error;
      }
      throw new SandboxError(
        `Failed to create seed bundle (${summarizeGitError(error)}): ensure local git is available and retry`,
      );
    }
    const content = await startupStep('seed.read', () => readFile(bundlePath));
    return {
      content,
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  }

  /** ACP adapters receive explicitly configured provider settings. */
  private collectLlmEnv(): Array<[string, string]> {
    try {
      const { agent, apiKey, baseUrl, model } = providerSettings(
        this.config.get<string>('BUG_RCA_AGENT'),
      );
      if (this.codexSubscription) {
        if (
          agent !== 'codex' ||
          !this.remote.isLocal ||
          process.platform !== 'linux' ||
          this.config.get<string>(apiKey) ||
          this.config.get<string>(baseUrl) ||
          this.config.get<string>('BUG_RCA_ACP_AGENT_COMMAND')
        )
          throw Error(
            'Codex subscription requires local Linux Docker and the official Codex adapter.',
          );
        const configuredModel = this.config.get<string>(model)?.trim();
        const effort = codexEffort(
          this.config.get<string>('BUG_RCA_CODEX_EFFORT'),
        );
        return [
          ['BUG_RCA_AGENT', agent],
          ['BUG_RCA_CODEX_SUBSCRIPTION', '1'],
          ['CODEX_HOME', codexHome],
          ...(configuredModel
            ? [[model, configuredModel] as [string, string]]
            : []),
          ...(effort
            ? [['BUG_RCA_CODEX_EFFORT', effort] as [string, string]]
            : []),
        ];
      }
      const entries = [apiKey, baseUrl, model].map((name): [string, string] => {
        const value = this.config.get<string>(name);
        if (!value?.trim())
          throw Error(
            `Missing required sandbox model configuration (${name}): set ${name} in createAnalyzer config and retry`,
          );
        return [name, value];
      });
      validateProviderUrl(this.config.get<string>(baseUrl), baseUrl);
      entries.unshift(['BUG_RCA_AGENT', agent]);
      if (agent === 'codex') {
        const effort = codexEffort(
          this.config.get<string>('BUG_RCA_CODEX_EFFORT'),
        );
        if (effort) entries.push(['BUG_RCA_CODEX_EFFORT', effort]);
      }
      const adapter = this.config.get<string>('BUG_RCA_ACP_AGENT_COMMAND');
      if (adapter !== undefined)
        entries.push(['BUG_RCA_ACP_AGENT_COMMAND', adapter]);
      return entries;
    } catch (error) {
      throw new SandboxError((error as Error).message);
    }
  }

  /** Reject newline or NUL in values because Docker reads the env file line by line. */
  private buildEnvFile(
    params: {
      repoKey: string;
      baseSha: string;
      seedSha256: string;
      ttlSec: number;
    },
    llmEnv: Array<[string, string]>,
  ): Buffer {
    const entries: Array<[string, string]> = [
      ['RCA_REPOS', `${params.repoKey}:${params.baseSha}`],
      ['RCA_SEED_SHA256', params.seedSha256],
      ['RCA_TTL_SEC', String(params.ttlSec)],
      ...llmEnv,
    ];
    for (const [name, value] of entries) {
      if (/[\r\n\0]/.test(value)) {
        throw new SandboxError(
          `Sandbox environment variable ${name} contains a newline or NUL byte: env-file cannot represent it; check this configuration`,
        );
      }
    }
    return Buffer.from(
      entries.map(([name, value]) => `${name}=${value}\n`).join(''),
      'utf8',
    );
  }

  private async createVolumes(analysisId: string): Promise<void> {
    for (const volume of [
      `bug-rca-seed-${analysisId}`,
      `bug-rca-ws-${analysisId}`,
    ]) {
      await this.docker([
        'volume',
        'create',
        ...this.labelArgs(analysisId),
        volume,
      ]);
    }
  }

  private async initializeWorkspaceVolume(analysisId: string): Promise<void> {
    await this.docker([
      'run',
      '--rm',
      '--name',
      `bug-rca-volume-init-${analysisId}`,
      ...this.labelArgs(analysisId),
      '--network',
      'none',
      '--read-only',
      '--memory',
      HELPER_MEMORY,
      '--memory-swap',
      HELPER_MEMORY,
      '--user',
      '0:0',
      '--cap-drop',
      'ALL',
      '--cap-add',
      'CHOWN',
      '--security-opt',
      'no-new-privileges',
      '--mount',
      `type=volume,src=bug-rca-ws-${analysisId},dst=/run-volume,volume-nocopy`,
      '--entrypoint',
      '/bin/sh',
      this.image,
      '-ec',
      'mkdir -p /run-volume/.rca; chown node:node /run-volume /run-volume/.rca',
    ]);
  }

  /** Stream the bundle and runtime assets as ustar into the seed volume through a stopped helper. */
  private async uploadSeed(
    analysisId: string,
    repoKey: string,
    bundle: Buffer,
  ): Promise<void> {
    const helper = `bug-rca-seedload-${analysisId}`;
    await this.docker([
      'create',
      '--name',
      helper,
      ...this.labelArgs(analysisId),
      '--memory',
      HELPER_MEMORY,
      '--memory-swap',
      HELPER_MEMORY,
      '--mount',
      `type=volume,src=bug-rca-seed-${analysisId},dst=/seed`,
      '--entrypoint',
      '/bin/true',
      this.image,
    ]);
    const tar = createUstarArchive([
      { name: `${repoKey}.bundle`, content: bundle },
      ...loadRuntimeAssets(),
    ]);
    await this.docker(['cp', '-', `${helper}:/seed`], {
      stdin: tar,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
    await this.docker(['rm', helper]);
  }

  /** Build sandbox docker create arguments with port publishing and swap disabled. */
  sandboxCreateArgs(analysisId: string): string[] {
    const memory =
      this.config.get<string>('BUG_RCA_SANDBOX_MEMORY')?.trim() ??
      SANDBOX_MEMORY;
    const cpus = this.config.get<string>('BUG_RCA_SANDBOX_CPUS')?.trim() ?? '4';
    if (!/^[1-9]\d*[gm]$/i.test(memory))
      throw new SandboxError(
        'Invalid BUG_RCA_SANDBOX_MEMORY: use a positive integer followed by g or m, such as 8g.',
      );
    if (
      !Number.isFinite(Number(cpus)) ||
      Number(cpus) <= 0 ||
      Number(cpus) > 64
    )
      throw new SandboxError(
        'Invalid BUG_RCA_SANDBOX_CPUS: use a number greater than 0 and at most 64.',
      );
    return [
      'create',
      '--name',
      sandboxName(analysisId),
      ...this.labelArgs(analysisId),
      '--network',
      this.network,
      '--read-only',
      '--tmpfs',
      '/tmp:rw,size=1g',
      '--tmpfs',
      '/home/node:rw,size=512m,uid=1000,gid=1000',
      ...(this.codexSubscription
        ? [
            '--tmpfs',
            `${codexHome}:rw,nosuid,nodev,noexec,mode=0700,uid=1000,gid=1000,size=64m`,
          ]
        : []),
      '--mount',
      `type=volume,src=bug-rca-seed-${analysisId},dst=/seed,readonly`,
      '--mount',
      `type=volume,src=bug-rca-ws-${analysisId},dst=/workspace`,
      '--cpus',
      String(Number(cpus)),
      '--memory',
      memory.toLowerCase(),
      '--memory-swap',
      memory.toLowerCase(),
      '--pids-limit',
      '2048',
      '--shm-size',
      '1g',
      '--security-opt',
      'no-new-privileges',
      ...(this.codexSubscription
        ? [
            '--security-opt',
            'seccomp=unconfined',
            '--security-opt',
            this.config.get<string>('BUG_RCA_CODEX_APPARMOR_PROFILE') ===
            'bug-rca-codex'
              ? 'apparmor=bug-rca-codex'
              : 'apparmor=unconfined',
          ]
        : []),
      '--env-file',
      '/dev/stdin',
      this.image,
    ];
  }

  private async createContainer(
    analysisId: string,
    args: string[],
    envFile: Buffer,
  ): Promise<void> {
    if (!this.remote.isLocal) {
      await this.docker(args, { stdin: envFile });
      return;
    }

    // Node's local child stdin is a socket on Unix and Docker opens --env-file
    // by path. Use a private file on both platforms.
    const dir = await mkdtemp(
      path.join(this.workspaceRoot, analysisId, '.docker-env-'),
    );
    const file = path.join(dir, 'env');
    try {
      await writeFile(file, envFile, { flag: 'wx', mode: 0o600 });
      const fileArgs = [...args];
      fileArgs[fileArgs.indexOf('--env-file') + 1] = file;
      await this.docker(fileArgs);
    } finally {
      await rm(file, { force: true });
      await rmdir(dir);
    }
  }

  /** Check container state, wait for setup.json to report ready, then verify the pinned Claude Code executable. */
  private async waitReady(sandboxId: string): Promise<SandboxSetupReport> {
    const deadline =
      Date.now() + this.numberConfig('BUG_RCA_SETUP_TIMEOUT_MS', 600_000);
    let setup: SandboxSetupReport | null = null;
    let operation = 'inspect';
    let lastFailure: SshRemoteError['kind'] | undefined;
    const timeoutError = () =>
      new SandboxError(
        `Sandbox setup timed out (exceeded ${this.numberConfig('BUG_RCA_SETUP_TIMEOUT_MS', 600_000) / 1000}s, ${setup ? 'runner not ready' : 'setup.json not ready'}; last check ${operation}${lastFailure ? `, remote error kind ${lastFailure}` : ''}): check SSH connectivity, remote Docker load, and /workspace/.rca/setup.log, or increase BUG_RCA_SETUP_TIMEOUT_MS`,
      );
    const probeTimeout = () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timeoutError();
      return Math.min(DEFAULT_TIMEOUT_MS, remaining);
    };
    for (;;) {
      try {
        operation = 'inspect';
        const status = (
          await this.docker(['inspect', '-f', '{{.State.Status}}', sandboxId], {
            timeoutMs: probeTimeout(),
          })
        ).stdout.trim();
        if (status === 'exited' || status === 'dead') {
          const logs = await this.docker(['logs', '--tail', '50', sandboxId], {
            timeoutMs: probeTimeout(),
          }).catch((error: unknown) => ({ stdout: '', stderr: String(error) }));
          throw new SandboxError(
            `Sandbox container exited before becoming ready (status ${status}): log tail: ${`${logs.stdout}\n${logs.stderr}`.trim().slice(-1500)}; fix the image or repository setup script based on the logs and retry`,
          );
        }
        if (!setup) {
          operation = 'setup.json';
          setup = await this.readSetup(sandboxId, probeTimeout());
        }
        if (setup) {
          operation = 'runner-cli';
          const runner = await probeRunner(
            createDockerRunnerInvoker(this.remote, sandboxId),
            probeTimeout(),
          );
          operation = 'image-digest';
          const { stdout } = await this.docker(
            ['inspect', '-f', '{{.Image}}', sandboxId],
            { timeoutMs: probeTimeout() },
          );
          const imageDigest = stdout.trim();
          if (!/^sha256:[a-f0-9]{64}$/.test(imageDigest))
            throw new SandboxError(
              'Docker returned an invalid image configuration digest.',
            );
          const manifest = await this.docker(
            ['image', 'inspect', '-f', '{{json .RepoDigests}}', imageDigest],
            { timeoutMs: probeTimeout() },
          );
          const references: unknown = JSON.parse(manifest.stdout);
          if (
            references !== null &&
            (!Array.isArray(references) ||
              !references.every(
                (value: unknown) =>
                  typeof value === 'string' &&
                  /^[\w./:-]+@sha256:[a-f0-9]{64}$/.test(value),
              ))
          )
            throw new SandboxError(
              'Docker returned invalid registry image digests.',
            );
          const imageRepoDigests = (references as string[] | null) ?? [];
          probeTimeout();
          return {
            ...setup,
            runner: { ...runner, imageDigest, imageRepoDigests },
          };
        }
      } catch (error) {
        if (!(error instanceof SshRemoteError)) throw error;
        const retryable =
          error.kind === 'transport' || error.kind === 'timeout';
        currentBugRcaTrace()?.event('sandbox.readiness.probe_failed', {
          operation,
          failureKind: error.kind,
          retryable,
          remainingMs: Math.max(0, deadline - Date.now()),
        });
        if (!retryable) throw error;
        lastFailure = error.kind;
      }
      if (Date.now() >= deadline) throw timeoutError();
      await delay(Math.min(this.pollIntervalMs, deadline - Date.now()));
    }
  }

  /** Return null while setup.json is absent and throw if setup reports failure. */
  private async readSetup(
    sandboxId: string,
    timeoutMs: number,
  ): Promise<SandboxSetupReport | null> {
    let stdout: string;
    try {
      ({ stdout } = await this.docker(
        ['exec', sandboxId, 'cat', `${WORKSPACE_DIR}/.rca/setup.json`],
        { timeoutMs },
      ));
    } catch (error) {
      if (
        error instanceof SshRemoteError &&
        error.kind === 'command' &&
        error.exitCode === 1 &&
        /setup\.json.*No such file or directory/i.test(error.stderr)
      )
        return null;
      throw error;
    }
    let parsed: { status?: unknown; note?: unknown; repos?: unknown };
    try {
      parsed = JSON.parse(stdout) as typeof parsed;
    } catch {
      return null;
    }
    if (parsed.status === 'failed') {
      throw new SandboxError(
        `Sandbox setup failed: ${typeof parsed.note === 'string' && parsed.note ? parsed.note : 'unknown reason'}; inspect /workspace/.rca/setup.log inside the container and retry`,
      );
    }
    if (parsed.status !== 'ready') {
      return null;
    }
    return {
      repos: Array.isArray(parsed.repos)
        ? (parsed.repos as SandboxSetupReport['repos'])
        : [],
    };
  }

  async status(sandboxId: string): Promise<SandboxState> {
    analysisIdOf(sandboxId);
    let stdout: string;
    try {
      ({ stdout } = await this.docker([
        'inspect',
        '-f',
        '{{.State.Status}}',
        sandboxId,
      ]));
    } catch (error) {
      if (
        error instanceof SshRemoteError &&
        /No such (object|container)/i.test(error.stderr)
      ) {
        return 'missing';
      }
      throw error;
    }
    const status = stdout.trim();
    if (status === 'running') {
      return 'running';
    }
    if (status === 'created' || status === 'restarting') {
      return 'starting';
    }
    return 'exited';
  }

  async collect(
    sandboxId: string,
    limits: SandboxCollectLimits,
  ): Promise<SandboxArtifacts> {
    try {
      return await this.collectArtifacts(sandboxId, limits);
    } catch (error) {
      throw collectionFailure(error, 'collect');
    }
  }

  private async collectArtifacts(
    sandboxId: string,
    limits: SandboxCollectLimits,
  ): Promise<SandboxArtifacts> {
    const deadlineAt = Date.now() + 180_000;
    analysisIdOf(sandboxId);
    const state = this.sandboxes.get(sandboxId);
    const repoKeys =
      state?.repoKeys ??
      (await this.readSetup(sandboxId, 30_000))?.repos.map(
        (entry) => entry.repoKey,
      );
    if (
      !repoKeys ||
      repoKeys.length !== 1 ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(repoKeys[0])
    )
      throw new CollectionFailure(
        'collect',
        'configuration',
        null,
        null,
        'repository_unknown',
      );
    await this.docker(
      [
        'exec',
        sandboxId,
        'node',
        `${dockerRunnerDirectory}/sandbox-collect.cjs`,
      ],
      {
        timeoutMs: 5 * 60_000,
      },
    );

    const diffs: SandboxArtifacts['diffs'] = [];
    for (const repoKey of repoKeys) {
      const diffPath = `${WORKSPACE_DIR}/.rca/out/${repoKey}.diff`;
      const size = Number(
        (
          await this.docker(['exec', sandboxId, 'stat', '-c', '%s', diffPath])
        ).stdout.trim(),
      );
      if (!Number.isFinite(size)) {
        throw new SandboxError(
          `Failed to read debug diff size for ${repoKey}: verify sandbox-collect.cjs generated ${diffPath}`,
        );
      }
      const { stdout } = await this.docker(
        [
          'exec',
          sandboxId,
          'head',
          '-c',
          String(limits.maxDiffBytes),
          diffPath,
        ],
        { maxBuffer: limits.maxDiffBytes + 1024 },
      );
      diffs.push({
        repoKey,
        diff: stdout,
        truncated: size > limits.maxDiffBytes,
        bytes: size,
      });
    }

    const evidence: SandboxArtifacts['evidence'] = [];
    const warnings: string[] = [];
    let transferred = true;
    let frontendState: 'not_started' | 'finalized' | 'partial' | undefined;
    const listing = (
      await this.docker([
        'exec',
        sandboxId,
        'find',
        `${WORKSPACE_DIR}/.rca/evidence`,
        '-maxdepth',
        '1',
        '-type',
        'f',
        '-printf',
        '%s %f\\n',
      ])
    ).stdout;
    const files = listing
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const index = line.indexOf(' ');
        return {
          bytes: Number(line.slice(0, index)),
          name: line.slice(index + 1),
        };
      })
      .filter(
        (file) => Number.isFinite(file.bytes) && evidenceName.test(file.name),
      )
      .sort(evidenceOrder);
    let total = 0;
    for (const file of files) {
      if (evidence.length >= limits.maxEvidenceFiles) {
        transferred = false;
        warnings.push(
          `Evidence file count exceeded ${limits.maxEvidenceFiles}; some files were not archived`,
        );
        console.warn(
          `Sandbox ${sandboxId} exceeded ${limits.maxEvidenceFiles} evidence files; remaining files skipped`,
        );
        break;
      }
      if (total + file.bytes > limits.maxEvidenceBytes) {
        transferred = false;
        warnings.push(
          `Evidence ${file.name} exceeded this run archive size limit and was not archived`,
        );
        console.warn(
          `Sandbox ${sandboxId} evidence file ${file.name} (${file.bytes} bytes) exceeded total size limit; skipped`,
        );
        continue;
      }
      let content: Buffer;
      try {
        const download = () => {
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0)
            throw new CollectionFailure('deadline', 'timeout', file.name);
          return bugRcaSpan('sandbox.evidence.download', () =>
            this.remote.execBinary(
              [
                this.remote.dockerBin,
                'exec',
                sandboxId,
                'cat',
                `${WORKSPACE_DIR}/.rca/evidence/${file.name}`,
              ],
              {
                maxBuffer: file.bytes + 1024,
                timeoutMs: Math.min(120_000, remaining),
              },
            ),
          );
        };
        try {
          content = (await download()).stdout;
        } catch (error) {
          // One bounded retry for a read-only operation; never retry command, integrity or configuration failures.
          if (
            !(error instanceof SshRemoteError) ||
            !['transport', 'timeout'].includes(error.kind)
          )
            throw error;
          currentBugRcaTrace()?.event('sandbox.evidence.retry', {
            file: file.name,
            kind: error.kind,
            attempt: 2,
          });
          warnings.push(
            `Initial download of evidence ${file.name} failed (${error.kind}); performed one read-only retry`,
          );
          content = (await download()).stdout;
        }
      } catch (error) {
        throw collectionFailure(error, 'download', file.name);
      }
      if (total + content.length > limits.maxEvidenceBytes)
        throw new CollectionFailure(
          'download',
          'integrity',
          file.name,
          null,
          'evidence_budget',
        );
      if (content.length !== file.bytes) {
        transferred = false;
        warnings.push(
          `Transferred size of evidence ${file.name} did not match manifest; recovery required`,
        );
      }
      if (file.name === 'frontend-observability.json')
        frontendState = frontendStateOf(content);
      total += content.length;
      evidence.push({
        name: file.name,
        mime: evidenceMime(file.name),
        bytes: content.length,
        content,
      });
    }
    warnings.push(...frontendWarnings(frontendState));
    return {
      diffs,
      evidence,
      collection: {
        complete: transferred,
        warnings,
        ...(frontendState ? { frontendState } : {}),
      },
    };
  }

  async retainDiagnostics(sandboxId: string): Promise<void | 'removed'> {
    if (this.codexSubscription) {
      // Do not retain a credentialed container. Its login is returned before
      // removal even when some private diagnostics could not be collected.
      await this.destroy(sandboxId);
      return 'removed';
    }
    const analysisId = analysisIdOf(sandboxId);
    const directory = path.join(this.workspaceRoot, 'retained-diagnostics');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // Record the retained resource before stopping it.
    await writeFile(
      path.join(directory, `${analysisId}.json`),
      JSON.stringify({
        analysisId,
        sandboxId,
        retainedAt: Date.now(),
        reason: 'diagnostics_not_transferred',
      }),
      { mode: 0o600 },
    );
    await this.docker(['stop', '--time', '5', sandboxId], {
      timeoutMs: 15_000,
    });
  }

  async destroy(sandboxId: string): Promise<void> {
    const analysisId = analysisIdOf(sandboxId);
    if (this.codexSubscription && this.sandboxes.get(sandboxId)?.hasCodexAuth) {
      delete this.sandboxes.get(sandboxId)!.hasCodexAuth;
      try {
        const { stdout } = await this.docker(
          [
            'exec',
            sandboxId,
            '/bin/sh',
            '-ec',
            'if [ -f "$CODEX_HOME/app-server.pid" ]; then pid=$(cat "$CODEX_HOME/app-server.pid"); kill -TERM "$pid" 2>/dev/null || true; while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done; fi; test ! -f "$CODEX_HOME/auth-rejected"; cat "$CODEX_HOME/auth.json"',
          ],
          {
            timeoutMs: 15_000,
            maxBuffer: 64 * 1024,
          },
        );
        this.codexSubscription.receiveAuth(stdout);
      } catch {
        this.codexSubscription.authUnavailable();
      }
    }
    await this.removeTolerant([
      'rm',
      '-f',
      sandboxId,
      `bug-rca-seedload-${analysisId}`,
      `bug-rca-volume-init-${analysisId}`,
    ]);
    await this.removeTolerant([
      'volume',
      'rm',
      `bug-rca-seed-${analysisId}`,
      `bug-rca-ws-${analysisId}`,
    ]);
    this.sandboxes.delete(sandboxId);
    await rm(path.join(this.workspaceRoot, analysisId), {
      recursive: true,
      force: true,
    }).catch((error: unknown) =>
      console.warn(
        `Failed to delete local sandbox directory (${analysisId}): ${error instanceof Error ? error.message : String(error)}; clean up this run directory manually`,
      ),
    );
  }

  /** Treat a missing container or volume as a successful delete. */
  private async removeTolerant(args: string[]): Promise<void> {
    try {
      await this.docker(args);
    } catch (error) {
      if (!isNoSuchError(error)) {
        throw error;
      }
    }
  }
}
