import path from 'node:path';
import { GitCodeService } from './adapters/git-code.service';
import { BugRcaAnalyzer } from './services/analysis/analyzer';
import type { Analyzer } from './services/analysis/analysis.types';
import type {
  AnalysisRuntime,
  CodexSubscription,
} from './services/analysis/runtime.types';
import type { RcaConfigPort } from './services/contracts/ports';
import { BugRcaAcpxService } from './services/investigation/acpx-agent.service';
import { codexAuthMode } from './services/runtime/provider-config.cjs';
import { DockerSandboxRunner } from './services/sandbox/docker-sandbox-runner.service';
import { LocalProcessSandboxRunner } from './services/sandbox/local-process-sandbox-runner.service';
import { createDockerRunnerBackend } from './services/sandbox/sandbox-transport';
import { LocalDockerRemote } from './services/sandbox/local-docker-remote';
import { SshRemote } from './services/sandbox/ssh-remote';

export type {
  AnalysisEvidence,
  AnalysisInput,
  AnalysisRepository,
  AnalysisResult,
  AnalysisRun,
  AnalysisStopReason,
  AnalysisSuspect,
  Analyzer,
  BugAttachment,
  BugSnapshot,
  ExecutionPolicy,
} from './services/analysis/analysis.types';
export type * from './services/analysis/runtime.types';
export {
  readWorkflowReproduction,
  workflowReproductionReport,
  type WorkflowReproductionReceipt,
} from './services/runtime/ci-reproduction.cjs';
export { runProjectCi } from './services/runtime/ci-project-cli.cjs';
export { loadProjectTestPolicy } from './services/investigation/project-execution-policy';

export interface AnalyzerOptions<Client = unknown> {
  archiveRoot: string;
  config?: Readonly<Record<string, string | undefined>>;
  runtime?: AnalysisRuntime<Client>;
  codexSubscription?: CodexSubscription;
}

export function createAnalyzer<Client>(
  options: AnalyzerOptions<Client>,
): Analyzer {
  if (!options.archiveRoot?.trim())
    throw new TypeError(
      'Missing archive directory: specify archiveRoot in createAnalyzer',
    );

  const archiveRoot = path.resolve(options.archiveRoot);
  const workDir = path.resolve(
    options.config?.BUG_RCA_WORKSPACE_DIR?.trim() ||
      path.join(archiveRoot, '.workspace'),
  );
  const values = {
    ...options.config,
    BUG_RCA_WORKSPACE_DIR: workDir,
  } as Record<string, string | undefined>;
  const config: RcaConfigPort = {
    get<T>(key: string, fallback?: T): T | undefined {
      return (
        (Object.hasOwn(values, key)
          ? (values[key] as T | undefined)
          : undefined) ?? fallback
      );
    },
  };

  const backend = config.get<string>('BUG_RCA_RUNTIME_BACKEND', 'docker');
  if (backend !== 'docker' && backend !== 'local-process')
    throw new Error(
      'Invalid BUG_RCA_RUNTIME_BACKEND: set it to docker or local-process.',
    );
  const codexAuth = codexAuthMode(config.get<string>('BUG_RCA_CODEX_AUTH'));
  if (codexAuth === 'local' && backend !== 'local-process')
    throw new Error(
      'Local Codex login requires BUG_RCA_RUNTIME_BACKEND=local-process and BUG_RCA_AGENT=codex.',
    );
  if (
    backend === 'local-process' &&
    (options.codexSubscription ||
      config.get('BUG_RCA_CODEX_SUBSCRIPTION') !== undefined)
  )
    throw new Error(
      'Codex subscription requires local Linux Docker and the official Codex ACP adapter.',
    );
  if (options.runtime)
    return new BugRcaAnalyzer(archiveRoot, config, options.runtime);
  const git = new GitCodeService(path.join(workDir, 'gitcode'));
  if (backend === 'local-process') {
    const sandbox = new LocalProcessSandboxRunner(config, git, workDir);
    return new BugRcaAnalyzer(archiveRoot, config, {
      sandbox,
      agent: new BugRcaAcpxService(sandbox),
    });
  }

  const mode = config.get<string>('BUG_RCA_DOCKER_MODE')?.trim().toLowerCase();
  if (mode !== undefined && mode !== 'ssh' && mode !== 'local')
    throw new Error('Invalid BUG_RCA_DOCKER_MODE: set it to ssh or local.');
  const host = config.get<string>('BUG_RCA_DOCKER_HOST')?.trim().toLowerCase();
  const remote =
    mode === 'local' || host === 'local'
      ? new LocalDockerRemote(config)
      : new SshRemote(config);
  return new BugRcaAnalyzer(archiveRoot, config, {
    sandbox: new DockerSandboxRunner(
      config,
      git,
      remote,
      options.codexSubscription,
    ),
    agent: new BugRcaAcpxService(createDockerRunnerBackend(remote)),
  });
}
