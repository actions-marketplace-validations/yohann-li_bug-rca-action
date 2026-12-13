type Facts = Record<string, boolean | number | string>;
type Binding = {
  repo: string;
  issue: number;
  commit: string;
  runId: string;
  attempt: string;
};

export type WorkflowReproductionReceipt = Binding & { version: 2 } & (
    | {
        status: 'observed';
        input: string;
        expected: Facts;
        actual: Facts;
        exitCode: number;
        comparison?: Facts;
        intervention?: {
          file: string;
          line: number;
          before: string;
          after: string;
          actual: Facts;
        };
      }
    | {
        status: 'preparation_failed' | 'not_executed';
        reason: string;
      }
    | {
        status: 'execution_failed';
        reason: string;
        exitCode?: number;
      }
  );

export const receiptFile: string;
export function readWorkflowReproduction(
  file: string,
  directory: string | undefined,
  binding: Binding,
): Promise<WorkflowReproductionReceipt | undefined>;
export function validateWorkflowReproduction(
  receipt: unknown,
  binding?: Partial<Binding>,
): WorkflowReproductionReceipt;
export function workflowMismatch(
  receipt?: WorkflowReproductionReceipt,
): boolean;
export function workflowReproductionReport(
  receipt: WorkflowReproductionReceipt,
): string;
