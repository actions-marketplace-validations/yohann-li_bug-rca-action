import path from 'node:path';
import type { SandboxArtifacts } from '../analysis/runtime.types';

const EVIDENCE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.log': 'text/plain',
  '.gz': 'application/gzip',
  '.zip': 'application/zip',
  '.har': 'application/json',
  '.jsonl': 'application/x-ndjson',
};
export const evidenceName = /^[A-Za-z0-9._-]{1,128}$/;

export function evidenceMime(name: string): string {
  return (
    EVIDENCE_MIME[path.extname(name).toLowerCase()] ??
    'application/octet-stream'
  );
}

export function evidenceOrder(
  a: { name: string },
  b: { name: string },
): number {
  return (
    Number(b.name === 'execution-receipts.md') -
      Number(a.name === 'execution-receipts.md') || a.name.localeCompare(b.name)
  );
}

type FrontendState = NonNullable<
  SandboxArtifacts['collection']
>['frontendState'];

export function frontendStateOf(content: Buffer): FrontendState {
  try {
    const summary = JSON.parse(content.toString('utf8')) as {
      scope?: string;
      state?: string;
    };
    if (
      summary.scope === 'frontend-browser' &&
      (summary.state === 'not_started' ||
        summary.state === 'finalized' ||
        summary.state === 'partial')
    )
      return summary.state;
  } catch {
    return 'partial';
  }
  return 'partial';
}

export function frontendWarnings(state: FrontendState): string[] {
  if (state === 'partial')
    return [
      'Frontend observability was only partially captured: inspect frontend-observability.json for interruptions, unfinished requests, truncation, or save failures',
    ];
  if (state === 'not_started')
    return [
      'No browser observability data was produced in this run; cannot confirm frontend runtime flow completeness—reproduce with native Playwright',
    ];
  return [];
}
