import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { GIT_LOG_TIMEOUT_MS } from '../../adapters/git-code.service';
import type {
  AnalysisTarget,
  SandboxArtifacts,
  SandboxCollectLimits,
  SandboxCreateRequest,
  SandboxHandle,
  SandboxRunner,
  SandboxState,
} from '../analysis/runtime.types';
import type { RcaConfigPort, RcaGitPort } from '../contracts/ports';
import {
  codexAuthMode,
  codexEffort,
  providerSettings,
  validateProviderUrl,
} from '../runtime/provider-config.cjs';
import { prepareFixedProject } from '../runtime/project-isolation.cjs';
import { CollectionFailure, collectionFailure } from './collection-failure';
import {
  evidenceMime,
  evidenceName,
  evidenceOrder,
  frontendStateOf,
  frontendWarnings,
} from './sandbox-artifacts';
import { runnerCliPath } from './runtime-assets';
import {
  cancelSandboxInvocation,
  probeRunner,
  type RunnerBackend,
  type RunnerInvoker,
  type RunnerOperation,
  type RunnerOptions,
  RunnerStartupError,
  SandboxTransportError,
} from './sandbox-transport';

const exec = promisify(execFile);
const loadRuntime = createRequire(__filename);
const noGitHooks =
  'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null');
const invocationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const subscriptionError =
  'Codex subscription requires local Linux Docker and the official Codex ACP adapter.';
const supportedPlatforms = new Set<NodeJS.Platform>([
  'linux',
  'win32',
  'darwin',
]);

type ProcessTree = { terminateInvocation(directory: string): void };
type LocalRun = {
  directory: string;
  workspaceDir: string;
  transportRoot: string;
  repository: SandboxCreateRequest['repository'];
  invoker: RunnerInvoker;
  calls: Set<Promise<unknown>>;
  launches: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  stopping?: Promise<void>;
  destroying?: Promise<void>;
  exited: boolean;
  retained: boolean;
};

export class LocalProcessInvoker implements RunnerInvoker {
  constructor(
    private readonly workspace: string,
    private readonly transportRoot: string,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  execRunner(
    operation: RunnerOperation,
    stdin: Buffer,
    options: RunnerOptions,
  ) {
    return new Promise<{ stdout: string }>((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [
          runnerCliPath,
          operation,
          '--workspace',
          this.workspace,
          '--transport-root',
          this.transportRoot,
        ],
        {
          cwd: this.workspace,
          env: this.env,
          windowsHide: true,
          timeout: options.timeoutMs,
          maxBuffer: options.maxBuffer,
          killSignal: 'SIGKILL',
        },
        (error, stdout) => {
          if (error)
            reject(new Error('Local ACP runner command failed: ' + operation));
          else resolve({ stdout });
        },
      );
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(stdin);
    });
  }
}

export class LocalProcessSandboxRunner implements SandboxRunner, RunnerBackend {
  private readonly runs = new Map<string, LocalRun>();
  private readonly processTree: ProcessTree;
  private readonly platform: NodeJS.Platform;

  constructor(
    private readonly config: RcaConfigPort,
    private readonly gitCode: RcaGitPort,
    private readonly workDir: string,
    deps: { platform?: NodeJS.Platform; processTree?: ProcessTree } = {},
  ) {
    if (this.config.get('BUG_RCA_CODEX_SUBSCRIPTION') !== undefined)
      throw Error(subscriptionError);
    this.platform = deps.platform ?? process.platform;
    if (!supportedPlatforms.has(this.platform))
      throw Error(
        'Local-process requires Linux, macOS, or Windows. Select the Docker backend or run on a supported platform.',
      );
    this.processTree =
      deps.processTree ??
      (loadRuntime('../runtime/sandbox-process-tree.cjs') as ProcessTree);
  }

  private modelEnv(): NodeJS.ProcessEnv {
    const { agent, apiKey, baseUrl, model } = providerSettings(
      this.config.get<string>('BUG_RCA_AGENT'),
    );
    const authMode = codexAuthMode(
      this.config.get<string>('BUG_RCA_CODEX_AUTH'),
    );
    const env: NodeJS.ProcessEnv = { BUG_RCA_AGENT: agent };
    const adapter = this.config.get<string>('BUG_RCA_ACP_AGENT_COMMAND');
    if (adapter !== undefined) env.BUG_RCA_ACP_AGENT_COMMAND = adapter;
    if (authMode === 'local') {
      if (agent !== 'codex')
        throw Error('Local Codex login requires BUG_RCA_AGENT=codex.');
      env.BUG_RCA_CODEX_AUTH = 'local';
      const configuredModel = this.config.get<string>(model);
      if (configuredModel !== undefined && configuredModel !== '') {
        if (!configuredModel.trim() || /[\r\n\0]/.test(configuredModel))
          throw Error(
            'Configure ' +
              model +
              ' in createAnalyzer config for the local-process backend.',
          );
        env[model] = configuredModel.trim();
      }
      const effort = codexEffort(
        this.config.get<string>('BUG_RCA_CODEX_EFFORT'),
      );
      if (effort) env.BUG_RCA_CODEX_EFFORT = effort;
      const codexPath = this.config.get<string>('BUG_RCA_CODEX_PATH');
      if (codexPath !== undefined) {
        if (!codexPath.trim() || /[\r\n\0]/.test(codexPath))
          throw Error(
            'Invalid BUG_RCA_CODEX_PATH in createAnalyzer config for the local-process backend.',
          );
        env.BUG_RCA_CODEX_PATH = codexPath.trim();
      }
      const codexHome =
        this.config.get<string>('BUG_RCA_CODEX_HOME')?.trim() ||
        process.env.CODEX_HOME?.trim() ||
        path.join(homedir(), '.codex');
      if (/[\r\n\0]/.test(codexHome))
        throw Error(
          'Invalid BUG_RCA_CODEX_HOME in createAnalyzer config for the local-process backend.',
        );
      env.BUG_RCA_CODEX_HOME = codexHome;
      env.CODEX_HOME = codexHome;
      return env;
    }
    for (const key of [apiKey, baseUrl, model]) {
      const value = this.config.get<string>(key);
      if (!value?.trim() || /[\r\n\0]/.test(value))
        throw Error(
          'Configure ' +
            key +
            ' in createAnalyzer config for the local-process backend.',
        );
      env[key] = value;
    }
    validateProviderUrl(env[baseUrl], baseUrl);
    if (agent === 'codex') {
      const effort = codexEffort(
        this.config.get<string>('BUG_RCA_CODEX_EFFORT'),
      );
      if (effort) env.BUG_RCA_CODEX_EFFORT = effort;
    }
    return env;
  }

  async create(request: SandboxCreateRequest): Promise<SandboxHandle> {
    const { analysisId, repository, ttlMs } = request;
    const { repoKey, baseSha, branch, gitUrl } = repository;
    if (
      !/^[a-z0-9-]{1,64}$/i.test(analysisId) ||
      !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(repoKey) ||
      !/^[a-f0-9]{40}$/.test(baseSha) ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs <= 0 ||
      ttlMs > 2_147_483_647
    )
      throw Error(
        'Invalid local sandbox analysis ID, repository, fixed SHA or TTL.',
      );
    const modelEnv = this.modelEnv();
    const root = path.join(this.workDir, 'local-runs');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const directory = path.join(await realpath(root), analysisId);
    const sandboxId = 'bug-rca-local-' + analysisId;
    if (this.runs.has(sandboxId)) throw Error('Local sandbox already exists.');
    await mkdir(directory, { mode: 0o700 });
    try {
      const workspaceDir = path.join(directory, 'workspace');
      const transportRoot = path.join(workspaceDir, '.rca/runtime/transport');
      const home = path.join(directory, 'home');
      const tmp = path.join(directory, 'tmp');
      for (const dir of [
        transportRoot,
        path.join(workspaceDir, '.rca/evidence'),
        home,
        tmp,
      ])
        await mkdir(dir, { recursive: true, mode: 0o700 });
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        ...(process.platform === 'win32'
          ? {
              SystemRoot: process.env.SystemRoot,
              ComSpec: process.env.ComSpec,
              PATHEXT: process.env.PATHEXT,
            }
          : {}),
        HOME: home,
        USERPROFILE: home,
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
        GIT_TERMINAL_PROMPT: '0',
      };
      const gitOptions = {
        env,
        timeout: GIT_LOG_TIMEOUT_MS,
        windowsHide: true,
      };
      const { repoDir } = await this.gitCode.fetchBranch(
        gitUrl,
        branch,
        baseSha,
      );
      const seed = path.join(directory, 'seed');
      const bundle = path.join(directory, 'source.bundle');
      await this.gitCode.createIsolatedClone({
        repoDir,
        branch,
        baseSha,
        targetDir: seed,
      });
      await exec('git', ['bundle', 'create', bundle, 'rca-base'], {
        ...gitOptions,
        cwd: seed,
        timeout: 600_000,
      });
      const refs = await exec(
        'git',
        ['bundle', 'list-heads', bundle],
        gitOptions,
      );
      if (refs.stdout.trim() !== baseSha + ' refs/heads/rca-base')
        throw Error('Local seed does not match baseSha.');
      await chmod(bundle, 0o400);
      await rm(seed, { recursive: true, force: true });
      const checkout = path.join(workspaceDir, repoKey);
      await exec(
        'git',
        [
          'clone',
          '--no-local',
          '--no-checkout',
          '--template=',
          bundle,
          checkout,
        ],
        gitOptions,
      );
      await exec('git', ['remote', 'remove', 'origin'], {
        ...gitOptions,
        cwd: checkout,
      });
      await exec('git', ['-c', noGitHooks, 'checkout', '--detach', baseSha], {
        ...gitOptions,
        cwd: checkout,
      });
      const head = await exec('git', ['rev-parse', 'HEAD'], {
        ...gitOptions,
        cwd: checkout,
      });
      if (head.stdout.trim() !== baseSha)
        throw Error('Local sandbox HEAD does not match baseSha.');
      request.signal?.throwIfAborted();
      const projectPath = this.config.get<string>('BUG_RCA_PROJECT_PATH');
      const invoker = new LocalProcessInvoker(workspaceDir, transportRoot, {
        ...env,
        ...modelEnv,
        ...(projectPath ? { BUG_RCA_LOCAL_PROJECT: '1' } : {}),
      });
      const runner = await probeRunner(invoker, 15_000);
      request.signal?.throwIfAborted();
      if (projectPath) {
        if (this.platform !== 'linux')
          throw new RunnerStartupError(
            'Fixed-commit project preparation with BUG_RCA_PROJECT_PATH requires Linux with Bubblewrap user namespaces.',
          );
        const preparationLimit = Math.min(120_000, ttlMs);
        const signal = AbortSignal.timeout(preparationLimit);
        try {
          await prepareFixedProject(
            checkout,
            { ...env, PATH: projectPath },
            baseSha,
            request.signal ? AbortSignal.any([signal, request.signal]) : signal,
            preparationLimit,
          );
        } catch (cause) {
          throw new RunnerStartupError(
            'Fixed-commit project preparation failed. Check .ci/project.json, the project interpreter, and whether Bubblewrap user namespaces are available.',
            { cause },
          );
        }
      }
      const setup = {
        repos: [
          {
            repoKey,
            headSha: baseSha,
            install: projectPath ? ('ok' as const) : ('skipped' as const),
            devServerUrl: null,
          },
        ],
        runner,
      };
      await writeFile(
        path.join(workspaceDir, '.rca/setup.json'),
        JSON.stringify({ status: 'ready', ...setup }),
        { mode: 0o600 },
      );
      const run: LocalRun = {
        directory,
        workspaceDir,
        transportRoot,
        repository,
        invoker,
        calls: new Set(),
        launches: new Set(),
        exited: false,
        retained: false,
      };
      run.timer = setTimeout(() => {
        void this.stop(run).catch((error: unknown) => {
          console.warn(
            'Local ACP cleanup failed for ' + sandboxId,
            error instanceof Error ? error.message : '',
          );
        });
      }, ttlMs);
      run.timer.unref();
      this.runs.set(sandboxId, run);
      return { sandboxId, workspaceDir, setup };
    } catch (error) {
      await chmod(path.join(directory, 'source.bundle'), 0o600).catch(
        () => undefined,
      );
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private targetRun(target: AnalysisTarget): LocalRun {
    const run = this.runs.get(target.sandboxId);
    if (!run || run.workspaceDir !== target.directory)
      throw new TypeError(
        'Local ACP target must match a workspace managed by this runner.',
      );
    return run;
  }

  validateTarget(target: AnalysisTarget) {
    this.targetRun(target);
  }

  createInvoker(target: AnalysisTarget): RunnerInvoker {
    const run = this.targetRun(target);
    return {
      execRunner: async (operation, stdin, options) => {
        if (
          this.runs.get(target.sandboxId) !== run ||
          (operation === 'start' && run.exited)
        )
          throw new SandboxTransportError(
            'Local process workspace is no longer running',
            'sandbox_unavailable',
          );
        if (operation === 'start') {
          const { invocation } = JSON.parse(stdin.toString()) as {
            invocation?: string;
          };
          if (typeof invocation !== 'string' || !invocationId.test(invocation))
            throw new SandboxTransportError('Invalid local ACP invocation');
          run.launches.add(invocation);
        }
        const call = run.invoker.execRunner(operation, stdin, options);
        run.calls.add(call);
        try {
          return await call;
        } finally {
          run.calls.delete(call);
        }
      },
    };
  }

  status(sandboxId: string): Promise<SandboxState> {
    const run = this.runs.get(sandboxId);
    return Promise.resolve(
      !run ? 'missing' : run.exited ? 'exited' : 'running',
    );
  }

  async collect(
    sandboxId: string,
    limits: SandboxCollectLimits,
  ): Promise<SandboxArtifacts> {
    const run = this.runs.get(sandboxId);
    if (!run)
      throw new CollectionFailure(
        'collect',
        'configuration',
        null,
        null,
        'repository_unknown',
      );
    try {
      const { repoKey, baseSha } = run.repository;
      const repository = path.join(run.workspaceDir, repoKey);
      const rca = path.join(run.workspaceDir, '.rca');
      const directory = path.join(rca, 'evidence');
      for (const candidate of [
        run.workspaceDir,
        repository,
        path.join(repository, '.git'),
        rca,
        directory,
      ]) {
        if (!(await lstat(candidate)).isDirectory())
          throw new CollectionFailure('collect', 'integrity');
      }
      const indexDir = await mkdtemp(path.join(run.directory, '.collect-'));
      let diff;
      try {
        const home = path.join(run.directory, 'home');
        const env = {
          PATH: process.env.PATH,
          SystemRoot:
            process.platform === 'win32' ? process.env.SystemRoot : undefined,
          HOME: home,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
          GIT_TERMINAL_PROMPT: '0',
          GIT_INDEX_FILE: path.join(indexDir, 'index'),
        };
        const gitOptions = {
          cwd: repository,
          env,
          timeout: GIT_LOG_TIMEOUT_MS,
          windowsHide: true,
        };
        const settings = ['-c', noGitHooks, '-c', 'core.fsmonitor=false'];
        const paths = [
          '--',
          '.',
          ':(exclude)node_modules',
          ':(exclude,glob)**/node_modules/**',
          ':(exclude,glob)**/.env.local',
        ];
        await exec('git', [...settings, 'read-tree', baseSha], gitOptions);
        await exec('git', [...settings, 'add', '-N', ...paths], gitOptions);
        diff = await boundedDiff(
          repository,
          env,
          [
            ...settings,
            '-c',
            'core.quotepath=false',
            'diff',
            '--no-ext-diff',
            '--no-textconv',
            baseSha,
            ...paths,
          ],
          limits.maxDiffBytes,
        );
      } finally {
        await rm(indexDir, { recursive: true, force: true });
      }
      const evidence: SandboxArtifacts['evidence'] = [];
      const warnings: string[] = [];
      let total = 0;
      let frontendState: NonNullable<
        SandboxArtifacts['collection']
      >['frontendState'];
      for (const entry of (await readdir(directory, { withFileTypes: true }))
        .filter(({ name }) => evidenceName.test(name))
        .sort(evidenceOrder)) {
        if (entry.isDirectory()) continue;
        const file = path.join(directory, entry.name);
        const stat = await lstat(file);
        if (!stat.isFile() || stat.nlink !== 1) {
          warnings.push(
            'Evidence ' +
              entry.name +
              ' is not an independent regular file and was not archived',
          );
          continue;
        }
        if (evidence.length >= limits.maxEvidenceFiles) {
          warnings.push(
            'Evidence file count exceeded ' +
              limits.maxEvidenceFiles +
              '; some files were not archived',
          );
          break;
        }
        if (stat.size > limits.maxEvidenceBytes - total) {
          warnings.push(
            'Evidence ' +
              entry.name +
              ' exceeded this run archive size limit and was not archived',
          );
          continue;
        }
        const handle = await open(
          file,
          constants.O_RDONLY |
            (constants.O_NOFOLLOW ?? 0) |
            (constants.O_NONBLOCK ?? 0),
        );
        try {
          const opened = await handle.stat();
          if (
            !opened.isFile() ||
            opened.nlink !== 1 ||
            opened.dev !== stat.dev ||
            opened.ino !== stat.ino ||
            opened.size !== stat.size
          )
            throw new CollectionFailure('download', 'integrity', entry.name);
          const content = Buffer.alloc(stat.size + 1);
          const { bytesRead } = await handle.read({ buffer: content });
          if (bytesRead !== stat.size)
            throw new CollectionFailure('download', 'integrity', entry.name);
          const bytes = content.subarray(0, bytesRead);
          if (entry.name === 'frontend-observability.json')
            frontendState = frontendStateOf(bytes);
          evidence.push({
            name: entry.name,
            mime: evidenceMime(entry.name),
            bytes: bytesRead,
            content: bytes,
          });
          total += bytesRead;
        } finally {
          await handle.close();
        }
      }
      const complete = warnings.length === 0;
      warnings.push(...frontendWarnings(frontendState));
      return {
        diffs: [{ repoKey, ...diff }],
        evidence,
        collection: {
          complete,
          warnings,
          ...(frontendState ? { frontendState } : {}),
        },
      };
    } catch (error) {
      throw collectionFailure(error, 'collect');
    }
  }

  private stop(run: LocalRun): Promise<void> {
    run.exited = true;
    clearTimeout(run.timer);
    run.stopping ??= (async () => {
      await Promise.allSettled(run.calls);
      const attempts = await Promise.allSettled(
        [...run.launches].map(async (id) => {
          try {
            await cancelSandboxInvocation(run.invoker, id);
          } catch {
            const directory = path.join(run.transportRoot, id);
            this.processTree.terminateInvocation(directory);
          }
        }),
      );
      const failure = attempts.find((attempt) => attempt.status === 'rejected');
      if (failure) throw failure.reason as Error;
    })().catch((error: unknown) => {
      run.stopping = undefined;
      throw error;
    });
    return run.stopping;
  }

  async retainDiagnostics(sandboxId: string): Promise<void> {
    const run = this.runs.get(sandboxId);
    if (!run) return;
    run.retained = true;
    await this.stop(run);
  }

  async destroy(sandboxId: string): Promise<void> {
    const run = this.runs.get(sandboxId);
    if (!run) return;
    run.destroying ??= (async () => {
      await this.stop(run);
      if (!run.retained) {
        await chmod(path.join(run.directory, 'source.bundle'), 0o600).catch(
          () => undefined,
        );
        await rm(run.directory, {
          recursive: true,
          force: true,
          maxRetries: 8,
          retryDelay: 50,
        });
        this.runs.delete(sandboxId);
      }
    })().finally(() => {
      run.destroying = undefined;
    });
    await run.destroying;
  }
}

async function boundedDiff(
  cwd: string,
  env: NodeJS.ProcessEnv,
  args: string[],
  limit: number,
) {
  const child = spawn('git', args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), GIT_LOG_TIMEOUT_MS);
  try {
    return await new Promise<{
      diff: string;
      bytes: number;
      truncated: boolean;
    }>((resolve, reject) => {
      let bytes = 0;
      const chunks: Buffer[] = [];
      child.stdout.on('data', (chunk: Buffer) => {
        if (bytes < limit) chunks.push(chunk.subarray(0, limit - bytes));
        bytes += chunk.length;
      });
      child.once('error', reject);
      child.once('close', (code) => {
        if (code !== 0) reject(Error('Local sandbox git diff failed.'));
        else
          resolve({
            bytes,
            truncated: bytes > limit,
            diff: Buffer.concat(chunks).toString('utf8'),
          });
      });
    });
  } finally {
    clearTimeout(timer);
  }
}
