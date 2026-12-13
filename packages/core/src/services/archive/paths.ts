export const archiveStateFile = 'state.json';
export const archiveSnapshotFile = 'bug-snapshot.json';
export const archiveEvidenceDirectory = 'evidence';
export const archiveLogsDirectory = 'logs';
export const archiveTraceDirectory = 'bug-rca';
export const analysisIdPattern =
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const archiveInvocationFile = (id: string) => `model-${id}.jsonl`;
