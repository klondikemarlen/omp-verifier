import { hasActiveRequestLease } from "#root/omp-plugin/file-lease.js";
import { retainedPinnedSupport } from "#root/omp-plugin/semantic-pinned-support.js";
import { requestEnvelope } from "#root/omp-plugin/semantic-request-lifecycle.js";
import {
  assessmentLeasePath,
  loadRequestForOperation,
  readRequiredCurrentState,
  readStoredRequest,
} from "#root/omp-plugin/semantic-request-store.js";
import {
  diagnosticNextAction,
  reviewLineage,
  reviewTiming,
  unmatchedReviewDiagnostics,
} from "#root/omp-plugin/semantic-review-diagnostics.js";
import { paginateSemanticReview, reviewPageProgress } from "#root/omp-plugin/semantic-review-pages.js";

// Observation only: never reconciles scope, records page delivery, or approves freshness.
export async function readSemanticDiagnostics({ cwd, requestPath, includeCheckLabel = false }) {
  const target = await loadRequestForOperation({
    cwd,
    requestPath,
  });
  const state = await readRequiredCurrentState(target.cacheDirectory, target.stateKey);
  const unmatched = unmatchedReviewDiagnostics(target, state);
  if (unmatched) return unmatched;

  const {
    stored,
    currentState,
    requestPath: currentPath,
  } = await readStoredRequest(target.cacheDirectory, target.checkId, state.requestId, {
    requireCurrent: false,
    observedState: state,
    stateKey: target.stateKey,
  });
  const result = requestEnvelope(stored.payload, currentPath, currentState);
  const view = paginateSemanticReview(result);
  const progress = reviewPageProgress(view, currentState);
  const superseded = target.requestId !== currentState.requestId;
  const diagnostics = currentState.diagnostics;
  const completedAt = diagnostics?.completedAt;
  const timing = reviewTiming(diagnostics, Date.now());
  const finalResult = currentState.consumed ? currentState.finalResult : null;
  const reviewedScope = finalResult?.scope;
  let phase = "awaiting-assessment";
  if (finalResult) {
    phase = "complete";
  } else if (result.reviewRequest.missingContext.length) {
    phase = "context-recovery";
  } else if (progress.nextPage !== null) {
    phase = "reading-pages";
  }

  let nextAction = null;
  if (!finalResult) {
    nextAction = diagnosticNextAction(superseded, phase);
  } else if (finalResult.status === "ERROR") {
    nextAction = "Correct the execution failure and prepare fresh verification with the same scope.";
  }
  let pickup = null;
  if (!finalResult) {
    const running = await hasActiveRequestLease(
      assessmentLeasePath(target, currentState),
      currentState.oneShotAssessment,
    );
    pickup = running ? "running" : "unconfirmed";
  }

  return {
    checkId: target.checkId,
    ...(includeCheckLabel && { checkLabel: stored.payload.check.label }),
    requestedId: target.requestId,
    currentId: currentState.requestId,
    superseded,
    status: finalResult?.status ?? "PENDING",
    pickup,
    ...(finalResult && currentState.assessmentModelSource && { modelSource: currentState.assessmentModelSource }),
    ...(finalResult && currentState.assessmentReviewers && { reviewers: currentState.assessmentReviewers }),
    settlement: finalResult
      ? {
          completedAt: completedAt === undefined ? null : new Date(completedAt).toISOString(),
          scope: reviewedScope
            ? {
                mode: reviewedScope.mode,
                reviewScope: reviewedScope.reviewScope ?? null,
                headCommit: reviewedScope.headCommit ?? null,
                baseCommit: reviewedScope.baseCommit ?? null,
                comparisonCommit: reviewedScope.comparisonCommit ?? null,
              }
            : null,
        }
      : null,
    phase,
    lastOperationAt: diagnostics?.lastOperationAt ? new Date(diagnostics.lastOperationAt).toISOString() : null,
    nextAction,
    freshness: "not-checked",
    selection: {
      reason: diagnostics?.selectionReason ?? "unrecorded",
      changedPaths: stored.payload.scope.changedPaths.length,
      contextSelectors:
        stored.payload.scope.contextPaths.length +
        (stored.payload.scope.callerContextPaths?.length ?? 0) +
        (stored.payload.scope.externalContextPaths?.length ?? 0) +
        retainedPinnedSupport(stored.payload.scope).length,
    },
    renewal: {
      reason: diagnostics?.renewalReason ?? "unrecorded",
      previousRequestId: diagnostics?.previousRequestId ?? null,
    },
    progress: {
      payloadBytes: view.totalBytes,
      pages: view.count,
      ...progress,
      batchIndex: view.batchIndex ?? null,
      batches: stored.payload.continuation?.batches.length ?? 0,
      completedBatches: Object.keys(currentState.batchAssessments ?? {}).length,
    },
    timing,
    lineage: reviewLineage(target.requestId, stored.payload, currentState, view, timing),
  };
}
