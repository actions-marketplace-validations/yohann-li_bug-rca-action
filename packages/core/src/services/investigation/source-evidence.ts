import type { AnalysisSourceEvidence } from '../analysis/runtime.types';

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function buildBugRcaSourceEvidence(
  descriptionText: string,
  observedBehavior?: string,
): AnalysisSourceEvidence {
  const reportText = normalize(descriptionText);
  const observed = normalize(observedBehavior ?? '');
  return observed
    ? { scope: 'actual_section', text: observed, reportText }
    : { scope: 'full_report', text: reportText, reportText };
}
