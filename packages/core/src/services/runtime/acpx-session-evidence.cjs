const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const {
  sha,
  object,
  bounded,
  matches,
  keys,
  integer,
  digest,
  hashJson,
  atomic,
  RunFailure,
} = require('./acpx-session-shared.cjs');
const {
  reportSource,
  structuredObservation,
  receiptFact,
  assembleReport,
} = require('./acpx-session-report.cjs');

const {
  comparisonChoices,
  validateReview,
} = require('./acpx-session-review.cjs');

const receiptId = /^check-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function createEvidenceReview({
  analysis,
  task,
  directory,
  executionEvidence,
  evidenceReference,
  record,
  env,
}) {
  const receipts = new Map();
  const reviewInventory = [];
  const issuedComparisons = new Map();
  const { maxExecutions, reviewOriginalArtifacts = [] } =
    analysis.context.executionPolicy.policy.testSelection ?? {};
  let executions = 0;
  let review;

  function verifyReceipt(item) {
    return {
      ...item,
      record: executionEvidence.readRecord({
        context: analysis.context,
        ref: item.record,
        includeOutput: true,
      }),
    };
  }

  function reviewReference(ref) {
    if (ref?.kind === 'receipt') {
      if (
        !keys(ref, ['kind', 'artifactRef', 'recordSha256']) ||
        !matches(receiptId, ref.artifactRef) ||
        !matches(sha, ref.recordSha256)
      )
        return 'invalid_reference';
      const receipt = receipts.get(ref.artifactRef);
      if (!receipt) return 'receipt_outside_invocation';
      if (receipt.record.recordSha256 !== ref.recordSha256)
        return {
          code: 'receipt_hash_mismatch',
          expectedSha256: receipt.record.recordSha256,
          claimedSha256: ref.recordSha256,
        };
      try {
        verifyReceipt(receipt);
      } catch {
        return 'receipt_unverifiable';
      }
      return;
    }
    const fields = ['kind', 'file', 'sha256'];
    if (ref?.kind === 'source') fields.push('repoKey', 'baseSha');
    if (
      !['artifact', 'source'].includes(ref?.kind) ||
      !keys(ref, fields) ||
      !bounded(ref.file, 256) ||
      !matches(sha, ref.sha256)
    )
      return 'invalid_reference';
    if (ref.kind === 'artifact' && /^check-[a-f0-9-]{36}\./i.test(ref.file))
      return 'use_receipt_reference';
    try {
      const { sha256, ...args } = ref;
      const actual = evidenceReference.handle({
        context: analysis.context,
        name: 'inspect_reference',
        args,
      });
      if (ref.kind === 'artifact' && staleCiEvidence(actual))
        return 'reference_unavailable';
      if (sha256 !== actual.sha256)
        return {
          code: 'reference_hash_mismatch',
          expectedSha256: actual.sha256,
          claimedSha256: sha256,
        };
    } catch {
      return 'reference_unavailable';
    }
  }

  function inspectArtifact(file) {
    const inspected = evidenceReference.handle({
      context: analysis.context,
      name: 'inspect_reference',
      args: { kind: 'artifact', file, lineCount: 100 },
    });
    if (staleCiEvidence(inspected)) throw Error('The bound CI evidence changed.');
    return inspected;
  }

  function staleCiEvidence({ file, sha256 }) {
    const original = analysis.context.workflowReproduction;
    return original?.file === file && original.sha256 !== sha256;
  }

  function readReviewReference(caller, args, fromEntry = true) {
    const result = evidenceReference.handle({
      context: analysis.context,
      name: 'inspect_reference',
      args,
    });
    if (result.kind === 'artifact' && staleCiEvidence(result))
      throw Error('The bound CI evidence changed.');
    const {
      kind,
      file,
      sha256,
      excerpt,
      startLine,
      startCharacter,
      lineCount,
      totalLines,
      truncated,
    } = result;
    if (
      fromEntry &&
      kind === 'artifact' &&
      startLine === 1 &&
      startCharacter === 0 &&
      lineCount === totalLines &&
      !truncated &&
      excerpt.trim() &&
      reviewOriginalArtifacts.some((ref) => ref.file === file && ref.sha256 === sha256)
    ) {
      const reads = (caller.reviewOriginalReads ??= new Map());
      if (
        reads.get(file)?.turnId !== caller.turnId ||
        reads.get(file)?.sha256 !== sha256
      ) {
        reads.set(file, { turnId: caller.turnId, sha256 });
        record('evidence_review.original_read', {
          sessionId: caller.entry.sessionId,
          turnId: caller.turnId,
          file,
          sha256,
        });
      }
    }
    return result;
  }

  function originalIntegrityGaps() {
    return reviewOriginalArtifacts.flatMap(({ file, sha256 }) => {
      try {
        if (inspectArtifact(file).sha256 === sha256) return [];
      } catch {}
      return [{ path: 'reviewOriginalArtifacts.' + file, code: 'original_changed_or_unavailable' }];
    });
  }

  function testBudget() {
    return maxExecutions === undefined ? {} : {
      remainingTestExecutions: Math.max(0, maxExecutions - executions),
    };
  }

  async function runSelectedTest(caller, args, signal, fromEntry = true) {
    const { entry, turnId } = caller;
    const name = 'run_tests';
    const value = await executionEvidence.handle({
      directory, context: analysis.context, name, args, signal, env,
      onTestAdmission() {
        if (maxExecutions !== undefined && executions >= maxExecutions)
          throw Error('Shared test execution budget exhausted');
        executions++;
        record('test_execution.admitted', {
          sessionId: entry.sessionId, turnId, planId: args.planId,
          ...(fromEntry ? {} : { delegated: true }),
          ...testBudget(),
        });
      },
    });
    recordReceipt(entry.sessionId, { name, args, receipt: value });
    return { ...value, ...testBudget() };
  }

  function artifactActual(file) {
    if (file.truncated || file.lineCount !== file.totalLines) return;
    try {
      const observation = JSON.parse(file.excerpt);
      if (object(observation) && Object.hasOwn(observation, 'actual'))
        return observation.actual;
    } catch {}
  }

  function comparisonActual(ref) {
    try {
      if (ref.kind === 'receipt') {
        const { record } = verifyReceipt(receipts.get(ref.artifactRef));
        if (record.recordSha256 === ref.recordSha256)
          return structuredObservation(record)?.actual;
      }
      if (ref.kind === 'artifact') {
        const file = inspectArtifact(ref.file);
        if (file.sha256 === ref.sha256) return artifactActual(file);
      }
    } catch {
      return undefined;
    }
  }

  function bindComparisons(reference, actual) {
    return comparisonChoices(actual).map((choice) => ({
      comparisonId:
        'cmp-' + hashJson([task.invocationId, reference, choice]).slice(0, 20),
      ...choice,
    }));
  }

  function offerComparisons(reference, actual) {
    const choices = bindComparisons(reference, actual);
    for (const { comparisonId } of choices)
      issuedComparisons.set(comparisonId, reference);
    return choices;
  }

  function lookupComparison(comparisonId) {
    const reference = issuedComparisons.get(comparisonId);
    if (!reference) return { issue: 'unknown_comparison_id' };
    const actual = comparisonActual(reference);
    const choice = bindComparisons(reference, actual).find(
      (candidate) => candidate.comparisonId === comparisonId,
    );
    return choice
      ? { choice, reference }
      : { issue: { code: 'comparison_evidence_changed', reference } };
  }

  function reviewEvidence({ offset = 0 }) {
    if (!integer(offset, 0, reviewInventory.length))
      throw Error('Invalid review evidence offset');
    const end = Math.min(offset + 8, reviewInventory.length);
    const evidence = reviewInventory.slice(offset, end).map((item) => {
      const facts = { kind: 'receipt', ...receiptFact(item) };
      try {
        const observation = structuredObservation(verifyReceipt(item).record);
        if (
          observation !== null &&
          JSON.stringify(observation).length <= 4000
        ) {
          const { artifactRef, recordSha256 } = facts;
          const reference = { kind: 'receipt', artifactRef, recordSha256 };
          const { expected, actual } = observation;
          const mismatch = Object.hasOwn(observation, 'expected') &&
            !isDeepStrictEqual(actual, expected);
          return {
            ...facts,
            observation,
            ...(mismatch ? { assertionMismatch: { expected, actual } } : {}),
            comparisons: offerComparisons(reference, actual),
          };
        }
        return {
          ...facts,
          observationGap: observation
            ? 'observation_preview_limit'
            : 'no_complete_structured_output',
        };
      } catch {
        return {
          kind: 'receipt',
          artifactRef: facts.artifactRef,
          observationGap: 'receipt_unverifiable',
        };
      }
    });
    const artifacts = [];
    if (offset === 0) {
      for (const name of analysis.initialEvidenceFiles) {
        try {
          const file = inspectArtifact(name);
          const reference = {
            kind: 'artifact',
            file: file.file,
            sha256: file.sha256,
          };
          artifacts.push({
            reference,
            comparisons: offerComparisons(reference, artifactActual(file)),
          });
        } catch {}
      }
    }
    return {
      evidence,
      artifacts,
      nextOffset: end < reviewInventory.length ? end : null,
    };
  }

  function submitReview(caller, items) {
    const sessionId = caller.entry.sessionId;
    const { turnId } = caller;
    review = undefined;
    const { gaps } = validateReview(items, reviewReference, lookupComparison);
    for (const { file, sha256 } of reviewOriginalArtifacts) {
      const read = caller.reviewOriginalReads?.get(file);
      if (read?.turnId !== turnId || read.sha256 !== sha256)
        gaps.push({ path: 'reviewOriginalArtifacts.' + file, code: 'complete_entry_read_required' });
    }
    gaps.push(...originalIntegrityGaps());
    if (!gaps.length) review = { sessionId, turnId, items };
    record('evidence_review.submitted', {
      sessionId,
      turnId,
      accepted: !!review,
      gaps,
    });
    return { accepted: !!review, gaps };
  }

  function recordReceipt(callerId, body) {
    if (!['run_check', 'run_tests'].includes(body.name))
      throw Error('Unknown execution receipt tool');
    const checked = executionEvidence.readRecord({
      context: analysis.context,
      ref: body.receipt,
    });
    const args = body.args ?? {};
    const expectedScript =
      typeof args.scriptPath === 'string' &&
      (path.isAbsolute(args.scriptPath)
        ? args.scriptPath
        : path.join(analysis.context.evidenceDirectory, args.scriptPath));
    if (
      (body.name === 'run_tests'
        ? !checked.testSelection || checked.testSelection.planId !== args.planId
        : checked.requestedTimeoutMs !== args.timeoutMs || checked.testSelection ||
          checked.script.originalPath !== expectedScript)
    )
      throw Error('Execution receipt does not match the tool arguments');
    const prior = receipts.get(checked.artifactRef);
    if (
      prior &&
      (prior.sessionId !== callerId ||
        prior.record.recordSha256 !== checked.recordSha256)
    )
      throw Error('Conflicting execution receipt binding');
    if (!prior) {
      const observation = {
        sessionId: callerId,
        name: body.name,
        record: checked,
      };
      receipts.set(checked.artifactRef, observation);
      reviewInventory.push(observation);
      record('execution_check.recorded', observation);
    }
    return { recorded: true };
  }

  function deliver(sessions, result, check) {
    let verified;
    try {
      verified = [...receipts.values()].map(verifyReceipt);
    } catch (error) {
      throw new RunFailure('final_report_invalid', error.message);
    }
    const { gaps, items } = validateReview(
      review?.items,
      reviewReference,
      lookupComparison,
    );
    gaps.push(...originalIntegrityGaps());
    if (gaps.length) {
      record('evidence_review.invalid_at_delivery', { gaps });
      throw new RunFailure(
        'final_report_invalid',
        'Missing or invalid structured evidence review',
      );
    }
    review = { ...review, items };
    result.report = assembleReport(sessions, verified, review);
    result.reportSha256 = digest(result.report);
    check();
    atomic(
      path.join(analysis.context.evidenceDirectory, 'execution-receipts.md'),
      executionEvidence.renderExecutionReceipts(
        verified.map(({ record }) => record),
      ),
    );
    analysis.evidenceJson('evidence-review', {
      analysisId: task.analysisId,
      invocationId: task.invocationId,
      ...review,
    });
    record('evidence_review.saved', review);
    record('sessions.delivery_saved', {
      source: reportSource,
      sha256: result.reportSha256,
      bytes: Buffer.byteLength(result.report),
    });
  }

  return {
    reviewEvidence,
    submitReview,
    recordReceipt,
    readReviewReference,
    runSelectedTest,
    testBudget,
    deliver,
  };
}

module.exports = { createEvidenceReview };
