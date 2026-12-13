import { BugRcaAcpxError } from './acpx-agent.service';
import { BugRcaOutputSchema } from './output.schema';
export interface BugRcaWorkflowCheckpoint {
  stage: string;
  issueId: string | null;
  data: unknown;
}

export const BUG_RCA_REPORT_MAX_CHARS = 200_000;
/** The archived report preserves evidence for semantic review. */
export async function runBugRcaAcpxWorkflow(options: {
  prompt: () => string;
  ask: (prompt: string) => Promise<unknown>;
  stage: (stage: string) => Promise<void>;
  checkpoint?: (item: BugRcaWorkflowCheckpoint) => Promise<void>;
}) {
  await options.stage('acpx_orchestrating');
  let text: unknown;
  try {
    text = await options.ask(options.prompt());
  } catch (error) {
    if (error instanceof BugRcaAcpxError && error.code === 'OUTPUT_INVALID')
      throw new BugRcaAcpxError(
        'OUTPUT_INVALID',
        'ACP analysis did not return valid report text: check this run archive',
      );
    throw error;
  }
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > BUG_RCA_REPORT_MAX_CHARS
  )
    throw new BugRcaAcpxError(
      'OUTPUT_INVALID',
      'ACP analysis did not return valid report text: check whether the final response is empty, over limit, or incomplete',
    );
  const report = { text, verificationStatus: 'pending_review' as const };
  await options.checkpoint?.({
    stage: 'report_received',
    issueId: null,
    data: report,
  });
  const output = BugRcaOutputSchema.parse({
    reportText: text,
    verificationStatus: 'pending_review',
    category: 'pending_review',
    layer: 'unknown',
    reproduced: false,
    screenshotsRead: false,
    reason: 'ACP analysis report generated; conclusions pending review',
    evidence:
      'Review the defect classification and causal explanation against the pinned revision, execution receipts, and raw session records.',
    reproductionSteps: [],
    apiObservations: [],
    suspects: [],
    confidence: 0,
  });
  return { report, output };
}
