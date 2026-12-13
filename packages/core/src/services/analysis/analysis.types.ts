import type { WorkflowReproductionReceipt } from '../runtime/ci-reproduction.cjs';

export interface ExecutionPolicy {
  enforcement: 'recorded' | 'enforced';
  maxCheckMs: number;
  constraints?: string[];
  testSelection?: {
    allowed: Record<string, string[]>;
    maxExecutions?: number;
    reviewOriginalArtifacts?: { file: string; sha256: string }[];
    plans: ({
      id: string;
      repoKey: string;
      baseSha: string;
      coverage: Record<string, string[]>;
      files: { file: string; sha256: string }[];
    } & (
      | {
          script: string;
          scriptSha256: string;
        }
      | {
          command: {
            executable: string;
            entry: string;
            args: string[];
            timeoutMs: number;
          };
        }
    ))[];
  };
}

export interface AnalysisRepository {
  repoKey: string;
  gitUrl: string;
  branch: string;
  baseSha: string;
  layer?: 'frontend' | 'backend';
}

export interface BugAttachment {
  filename: string;
  mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
  content: Uint8Array;
}

export interface BugSnapshot {
  bugId: string;
  serialNumber: string;
  subject: string;
  descriptionText: string;
  observedBehavior?: string;
  attachments?: readonly BugAttachment[];
}

export interface AnalysisInput {
  bugSnapshot: BugSnapshot;
  repository: AnalysisRepository;
  executionPolicy: ExecutionPolicy;
  workflowReproduction?: WorkflowReproductionReceipt;
}

export interface AnalysisEvidence {
  name: string;
  mime: string;
  bytes: number;
  path: string;
}

export interface AnalysisSuspect {
  repo: string;
  file: string;
  startLine: number;
  endLine: number;
  note?: string;
}

export interface AnalysisResult {
  reportText?: string;
  verificationStatus?: 'pending_review';
  category:
    'code_defect' | 'requirement_gap' | 'unlocatable' | 'pending_review';
  layer: 'frontend' | 'backend' | 'unknown';
  reproduced: boolean;
  screenshotsRead: boolean;
  reason: string;
  evidence: string;
  reproductionSteps: string[];
  apiObservations: {
    method: string;
    path: string;
    httpStatus: number;
    bodyCode: number | null;
    summary: string;
  }[];
  suspects: AnalysisSuspect[];
  confidence: number;
  verification?: {
    expectationReference: string;
    counterexample: { expected: string; actual: string; reference: string };
    mechanism: 'verified_code' | 'hypothesis' | 'unknown';
    causalLocation?: AnalysisSuspect;
    blockingMissing: string[];
  };
}

export type AnalysisStopReason =
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'ARCHIVE_ERROR'
  | 'SANDBOX_ERROR'
  | 'OUTPUT_INVALID';

export interface AnalysisRun {
  id: string;
  bugId: string;
  serialNumber: string;
  subject: string;
  contentHash: string;
  status: 'running' | 'success' | 'failed' | 'cancelled';
  stage: string;
  stopReason: AnalysisStopReason | null;
  errorMessage: string | null;
  repoVersions: { repoKey: string; baseSha: string }[];
  screenshots: {
    filename: string;
    mime: string;
    bytes: number;
    status: 'attached' | 'described' | 'skipped' | 'failed';
    note?: string;
    description?: string;
  }[];
  result: AnalysisResult | null;
  warnings: string[];
  debugDiff: string | null;
  debugDiffTruncated: boolean;
  evidence: AnalysisEvidence[];
  sandboxId: string | null;
  startedAt: number;
  finishedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface Analyzer {
  analyze(
    input: AnalysisInput,
    options?: { signal?: AbortSignal },
  ): Promise<AnalysisRun>;
}
