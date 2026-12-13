/** Adapter-observed events only: tool returns do not prove a bug was reproduced. */
export interface BugRcaExecutionActivity {
  businessToolCalls: number;
  completedToolCalls: number;
  failedToolCalls: number;
  tools: string[];
}

export function describeBugRcaActivity(
  activity?: BugRcaExecutionActivity,
): string {
  return activity
    ? `Execution audit: observed ${activity.businessToolCalls} business tool calls (${activity.completedToolCalls} succeeded, ${activity.failedToolCalls} failed); tools: ${activity.tools.join(', ') || 'none'}. Tool call records do not prove a defect was reproduced; request/response data, logs, and attachments still require verification.`
    : 'Execution audit unavailable: cannot assert from this alone that no requests were sent, no source code was explored, or no reproduction occurred.';
}
