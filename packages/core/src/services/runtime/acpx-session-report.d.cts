export interface ArchivedArtifact {
  source: string;
  archivedAs: string;
  bytes: number;
  sha256: string;
}

export function resolveExecutionReceiptLinks(
  report: string,
  artifacts: readonly ArchivedArtifact[],
): string;
