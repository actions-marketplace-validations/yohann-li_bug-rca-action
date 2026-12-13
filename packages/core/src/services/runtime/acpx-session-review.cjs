const {
  array,
  bounded,
  keys,
  matches,
  object,
  repoKey,
} = require('./acpx-session-shared.cjs');

const classifications = [
  'defect',
  'expected',
  'change',
  'new_request',
  'improvement',
  'pending',
];
const comparisonIdPattern = /^cmp-[a-f0-9]{20}$/;

const scalar = (value) =>
  value === null ||
  typeof value === 'boolean' ||
  Number.isFinite(value) ||
  (typeof value === 'string' && value.length <= 160);

function comparisonChoices(actual) {
  const choices = [];
  function visit(value, prefix) {
    if (prefix.length > 6 || choices.length >= 8) return;
    const entries = Array.isArray(value)
      ? value.slice(0, 16).map((item, index) => [String(index), item])
      : object(value)
        ? Object.entries(value).filter(([key]) => bounded(key, 128))
        : [];
    const rows = entries.filter(([, item]) => object(item));
    for (const [index, [firstKey, first]] of rows.entries()) {
      const metrics = Object.entries(first).filter(
        ([metric, value]) => bounded(metric, 128) && scalar(value),
      );
      if (!metrics.length) continue;
      for (let next = index + 1; next < rows.length; next++) {
        const [secondKey, second] = rows[next];
        for (const [metric, before] of metrics) {
          if (
            !Object.hasOwn(second, metric) ||
            !scalar(second[metric]) ||
            before === second[metric]
          )
            continue;
          choices.push({
            metric,
            samples: [
              { path: [...prefix, firstKey, metric], value: before },
              { path: [...prefix, secondKey, metric], value: second[metric] },
            ],
          });
          if (choices.length === 8) return;
        }
      }
    }
    for (const [key, nested] of entries) visit(nested, [...prefix, key]);
  }
  visit(actual, []);
  return choices;
}

function sameComparisonReference(left, right) {
  if (left?.kind !== right.kind) return false;
  return right.kind === 'receipt'
    ? left.artifactRef === right.artifactRef &&
        left.recordSha256 === right.recordSha256
    : left.file === right.file && left.sha256 === right.sha256;
}

function resolveComparison(causality, references, lookupComparison) {
  const { cause, alternative, comparisonId, predictions } = causality;
  if (
    !keys(causality, [
      'status',
      'cause',
      'alternative',
      'comparisonId',
      'predictions',
    ]) ||
    !bounded(cause, 160) ||
    !bounded(alternative, 160) ||
    cause.trim().toLowerCase() === alternative.trim().toLowerCase() ||
    !matches(comparisonIdPattern, comparisonId) ||
    !array(
      predictions,
      2,
      2,
      (sample) =>
        keys(sample, [
          'causeMechanism',
          'expected',
          'alternativeMechanism',
          'alternativeExpected',
        ]) &&
        bounded(sample.causeMechanism, 200) &&
        scalar(sample.expected) &&
        bounded(sample.alternativeMechanism, 200) &&
        scalar(sample.alternativeExpected),
    )
  )
    return { issue: 'invalid_comparison' };
  if (
    predictions.every(
      (sample) => sample.expected === sample.alternativeExpected,
    )
  )
    return {
      issue: {
        code: 'comparison_does_not_distinguish',
        detail: { cause, alternative, predictions },
      },
    };
  const { choice, reference, issue } = lookupComparison(comparisonId);
  if (issue) return { issue };
  const counterexamples = choice.samples.flatMap(
    ({ path, value }, sampleIndex) => {
      const claimed = predictions[sampleIndex].expected;
      return value === claimed ? [] : [{ sampleIndex, path, observed: value, claimed }];
    },
  );
  if (counterexamples.length)
    return { issue: { code: 'comparison_observation_mismatch', counterexamples } };
  let referenceIndex = references.findIndex((ref) =>
    sameComparisonReference(ref, reference),
  );
  if (referenceIndex < 0) {
    if (references.length === 8) return { issue: 'comparison_reference_limit' };
    referenceIndex = references.length;
    references = [...references, reference];
  }
  const samples = choice.samples.map(({ path }, index) => ({
    path,
    ...predictions[index],
  }));
  return {
    references,
    comparison: {
      status: 'compared',
      cause,
      alternative,
      comparisonId,
      referenceIndex,
      samples,
    },
  };
}

function validateReview(items, reviewReference, lookupComparison) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 12)
    return { gaps: [{ path: 'items', code: 'invalid_items' }] };
  if (JSON.stringify(items).length > 20_000)
    return { gaps: [{ path: 'items', code: 'review_too_large' }] };
  const reviewed = [];
  const gaps = [];
  const ids = new Set();
  const add = (path, issue) =>
    gaps.push(typeof issue === 'string' ? { path, code: issue } : { path, ...issue });
  for (const [index, item] of items.entries()) {
    const at = `items[${index}]`;
    if (
      !keys(item, [
        'id',
        'observation',
        'classification',
        'basis',
        'references',
        'causality',
        'pending',
      ])
    ) {
      add(at, 'invalid_item');
      continue;
    }
    if (!matches(repoKey, item.id) || ids.has(item.id))
      add(at + '.id', 'invalid_or_duplicate_id');
    ids.add(item.id);
    for (const field of ['observation', 'basis'])
      if (!bounded(item[field], 600)) add(at + '.' + field, 'required_text');
    if (!classifications.includes(item.classification))
      add(at + '.classification', 'invalid_classification');
    let references = item.references;
    const validReferenceList =
      Array.isArray(references) && references.length <= 8;
    if (!validReferenceList) add(at + '.references', 'invalid_references');
    else {
      for (const [i, ref] of references.entries()) {
        const issue = reviewReference(ref);
        if (issue) add(`${at}.references[${i}]`, issue);
      }
    }
    if (
      !Array.isArray(item.pending) ||
      item.pending.length > 4 ||
      ((item.classification === 'pending' ||
        item.causality?.status === 'pending') &&
        !item.pending.length)
    )
      add(at + '.pending', 'invalid_pending_items');
    else
      for (const [i, pending] of item.pending.entries()) {
        if (
          !keys(pending, ['question', 'neededEvidence', 'status', 'reason']) ||
          !['question', 'neededEvidence', 'reason'].every((field) =>
            bounded(pending[field], 160),
          ) ||
          !['available', 'blocked'].includes(pending.status)
        )
          add(`${at}.pending[${i}]`, 'invalid_pending_item');
      }
    let causality = item.causality;
    if (causality?.status === 'compared') {
      if (validReferenceList) {
        const resolved = resolveComparison(
          causality,
          references,
          lookupComparison,
        );
        if (resolved.issue) add(at + '.causality', resolved.issue);
        else {
          causality = resolved.comparison;
          references = resolved.references;
        }
      }
    } else if (
      !keys(causality, ['status']) ||
      !['pending', 'not_applicable'].includes(causality.status)
    ) {
      add(at + '.causality', 'invalid_causality');
    }
    if (
      validReferenceList &&
      !references.length &&
      item.classification !== 'pending'
    )
      add(at + '.references', 'evidence_required');
    reviewed.push({ ...item, references, causality });
  }
  return { gaps, items: reviewed };
}

module.exports = { comparisonChoices, validateReview };
