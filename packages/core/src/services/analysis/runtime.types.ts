import type {
  AnalysisInput,
  AnalysisRepository,
  AnalysisRun,
  BugAttachment,
  ExecutionPolicy,
} from './analysis.types';

export interface CodexSubscription {
  auth: string;
  receiveAuth: (auth: string) => void;
  rejectAuth: () => void;
  authUnavailable: () => void;
}

export interface SandboxCreateRequest {
  analysisId: string;
  repository: AnalysisRepository;
  /** Maximum sandbox lifetime. The in-container watchdog exits when it expires. */
  ttlMs: number;
  signal?: AbortSignal;
}

export interface SandboxSetupRepoReport {
  repoKey: string;
  headSha: string;
  install: 'ok' | 'failed' | 'skipped';
  devServerUrl: string | null;
  note?: string;
}

/** Ready setup state in /workspace/.rca/setup.json, written by the entrypoint. */
export interface SandboxSetupReport {
  repos: SandboxSetupRepoReport[];
  runner?: {
    protocol: number;
    node: string;
    agent: 'claude' | 'codex';
    adapter: 'official' | 'configured';
    dependencies: Record<string, string>;
    sha256: string;
    imageDigest?: string;
    imageRepoDigests?: string[];
  };
}

export interface SandboxHandle {
  sandboxId: string;
  /** CLI working directory inside the isolated sandbox. */
  workspaceDir: string;
  setup: SandboxSetupReport;
}

export interface SandboxArtifacts {
  /** Actual transfer completeness; partial observation is reported in its capture manifest. */
  collection?: {
    complete: boolean;
    warnings: string[];
    frontendState?: 'not_started' | 'finalized' | 'partial';
  };
  diffs: Array<{
    repoKey: string;
    diff: string;
    truncated: boolean;
    /** Original diff size in bytes before truncation. */
    bytes: number;
  }>;
  evidence: Array<{
    name: string;
    mime: string;
    bytes: number;
    content: Uint8Array;
  }>;
}

export interface SandboxCollectLimits {
  maxDiffBytes: number;
  maxEvidenceFiles: number;
  maxEvidenceBytes: number;
}

export type SandboxState = 'starting' | 'running' | 'exited' | 'missing';

export interface SandboxRunner {
  /** Create the sandbox, wait for readiness, and clean up before throwing on failure. */
  create(request: SandboxCreateRequest): Promise<SandboxHandle>;
  status(sandboxId: string): Promise<SandboxState>;
  collect(
    sandboxId: string,
    limits: SandboxCollectLimits,
  ): Promise<SandboxArtifacts>;
  /** Idempotent cleanup accepts missing resources. */
  destroy(sandboxId: string): Promise<void>;
  /** Stop compute and persist a hold against automatic deletion while diagnostics remain unarchived. */
  retainDiagnostics?(sandboxId: string): Promise<void | 'removed'>;
}

export interface AnalysisTarget {
  repoVersions?: AnalysisRun['repoVersions'];
  sandboxId: string;
  directory: string;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  transportIdleMs?: number;
  recoveryTimeoutMs?: number;
  maxToolCalls?: number;
}

export interface ExecutionPolicySnapshot {
  policyRef: string;
  sha256: string;
  policy: ExecutionPolicy & { schemaVersion: 1; constraints: string[] };
}

export interface ProjectProfileSnapshot {
  repoKey: string;
  baseSha: string;
  status: 'loaded' | 'missing' | 'not_applicable' | 'expired';
  version?: string;
  sha256?: string;
  manifestText?: string;
  files: { path: string; sha256: string; text: string }[];
}

export interface AnalysisMaterials {
  executionPolicy?: ExecutionPolicySnapshot;
  workflowReproduction?: AnalysisInput['workflowReproduction'];
  projectProfiles?: ProjectProfileSnapshot[];
  serialNumber: string;
  subject: string;
  descriptionText: string;
  screenshotMode: 'off' | 'describe';
  screenshots: Pick<
    AnalysisRun['screenshots'][number],
    'filename' | 'status' | 'description' | 'note'
  >[];
  repos: {
    repoKey: string;
    layer?: AnalysisRepository['layer'];
    baseSha: string;
    workspacePath: string;
    install: SandboxSetupRepoReport['install'];
    devServerUrl: string | null;
  }[];
}

export interface AnalysisSourceEvidence {
  scope: 'actual_section' | 'full_report';
  text: string;
  reportText: string;
}

export interface AnalysisPromptOptions {
  target: AnalysisTarget;
  files?: BugAttachment[];
  acpxAnalysis?: boolean;
  sourceEvidence?: AnalysisSourceEvidence;
  materials?: AnalysisMaterials;
}

export interface AnalysisDiagnostics {
  supported: boolean;
  complete: boolean;
  transferred: boolean;
}

export interface AnalysisAgent<Client> {
  createClient(target: AnalysisTarget): Promise<Client>;
  createSession(
    client: Client,
    title: string,
    target: AnalysisTarget,
  ): Promise<string>;
  promptAgentJson(
    client: Client,
    sessionId: string,
    prompt: string,
    context: string,
    tools: Record<string, boolean> | undefined,
    options: AnalysisPromptOptions,
  ): Promise<unknown>;
  collectDiagnostics(target: AnalysisTarget): Promise<AnalysisDiagnostics>;
}

export interface AnalysisRuntime<Client = unknown> {
  sandbox: SandboxRunner;
  agent: AnalysisAgent<Client>;
}
