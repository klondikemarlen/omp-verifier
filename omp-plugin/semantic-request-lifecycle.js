import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import {
  currentDefinition,
  previousSourceContext,
  validateFreshness,
} from "#root/omp-plugin/semantic-request-freshness.js";
import { discoverAutomaticVerification } from "#root/omp-plugin/verification-catalog.js";
import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { deliveryFindingMode } from "#root/omp-plugin/finding-scope.js";
import { isSemanticVerdict } from "#root/omp-plugin/semantic-assessment.js";
import { captureSemanticContext, validateSourceByteLimit } from "#root/omp-plugin/semantic-context.js";
import { semanticContextMissing } from "#root/omp-plugin/semantic-context-missing.js";
import { pinnedSupportScope, retainedPinnedSupport } from "#root/omp-plugin/semantic-pinned-support.js";
import { captureSemanticContinuation } from "#root/omp-plugin/semantic-continuation.js";
import { continuationReviewPayload } from "#root/omp-plugin/semantic-continuation-review.js";
import { retainReviewPredecessor } from "#root/omp-plugin/semantic-review-diagnostics.js";
import { paginateSemanticReview } from "#root/omp-plugin/semantic-review-pages.js";
import { MissingSemanticRequestState, requestBlock } from "#root/omp-plugin/semantic-request-errors.js";
import { obsoleteVerificationResult } from "#root/omp-plugin/verification-freshness.js";
import {
  GENERATION,
  loadRequestForOperation,
  persistRequest,
  readCurrentState,
  readHistoricalRequest,
  readStoredRequest,
  selectedRequestPath,
  withCheckLock,
} from "#root/omp-plugin/semantic-request-store.js";

const SELECTION_REASONS = new Set([
  "automatic-normal",
  "explicit-check",
  "manual-automatic",
  "default-normal",
  "explicit-quick-tweak",
  "explicit-normal",
  "explicit-rearchitecture",
  "full-delivery",
  "ambiguous-declaration",
  "unknown-declaration",
  "unrecorded",
]);

export async function captureRequest({
  check,
  repositoryRoot,
  changedPaths,
  contextPaths,
  callerContextPaths = [],
  externalContextPaths = [],
  pinnedSupportSelectors = [],
  supportHeadCommit,
  previousContext,
  maxSourceBytes,
  maxContextPaths,
  sourceRecovery,
  automaticScope,
  continuation = false,
  selectionReason,
  renewalReason = "initial",
  previousRequestId,
  includeReferenceGuides,
  exactChangedPaths,
}) {
  const createdAt = Date.now();
  const captureStartedAt = performance.now();
  const sourceByteLimit = validateSourceByteLimit(maxSourceBytes);
  const definition = await currentDefinition(check);
  const captured = await captureSemanticContext({
    repositoryRoot,
    changedPaths,
    contextPaths,
    callerContextPaths,
    externalContextPaths,
    pinnedSupportSelectors,
    supportHeadCommit,
    previousContext,
    maxSourceBytes: sourceByteLimit,
    maxContextPaths,
    sourceRecovery,
    delivery: automaticScope?.delivery,
    includeReferenceGuides,
    exactChangedPaths,
  });
  const missingContext = semanticContextMissing(definition.contract.requiredContext, captured);
  const requestId = randomUUID();
  const payload = {
    version: 1,
    requestId,
    ...(GENERATION ? { generation: GENERATION } : {}),
    nonce: randomUUID(),
    check: {
      id: check.id,
      label: definition.label,
      description: definition.description,
    },
    standard: {
      id: definition.contract.standardId,
      source: definition.contract.source,
      sourceDetails: definition.contract.sourceDetails,
      gold: definition.contract.gold,
      requiredContext: definition.contract.requiredContext,
      rubric: definition.contract.rubric,
    },
    scope: {
      repositoryRoot,
      changedPaths: captured.context.changedPaths,
      findingMode: deliveryFindingMode(automaticScope?.delivery, captured.context.changedPaths),
      contextPaths: [...contextPaths],
      callerContextPaths: [...callerContextPaths],
      ...(externalContextPaths.length ? { externalContextPaths: [...externalContextPaths] } : {}),
      ...pinnedSupportScope(pinnedSupportSelectors),
      ...(supportHeadCommit ? { supportHeadCommit } : {}),
      maxSourceBytes: sourceByteLimit,
      ...(maxContextPaths === undefined
        ? {}
        : {
            maxContextPaths,
          }),
      ...(sourceRecovery ? { sourceRecovery: { ...sourceRecovery } } : {}),
      ...(automaticScope ? { automatic: automaticScope } : {}),
    },
    context: captured.context,
    missingContext,
  };
  if (continuation) {
    payload.continuation = await captureSemanticContinuation(
      {
        repositoryRoot,
        changedPaths: payload.scope.changedPaths,
        contextPaths,
        callerContextPaths,
        externalContextPaths,
        pinnedSupportSelectors,
        supportHeadCommit,
        externalSnapshot: captured.context.externalContext,
        previousContext,
        maxSourceBytes: sourceByteLimit,
        maxContextPaths,
        sourceRecovery,
        automaticScope,
      },
      definition.contract.requiredContext,
    );
  }
  const stored = {
    payload,
    diagnostics: {
      createdAt,
      captureMs: performance.now() - captureStartedAt,
      selectionReason:
        selectionReason === undefined
          ? automaticScope
            ? "automatic-normal"
            : "explicit-check"
          : SELECTION_REASONS.has(selectionReason)
            ? selectionReason
            : "unrecorded",
      renewalReason,
      previousRequestId,
    },
    runtime: {
      manifestPath: check.manifestPath,
      packagePath: check.packagePath,
      manifestHash: definition.manifestHash,
      contractHash: definition.contract.contractHash,
      sourceHash: definition.contract.sourceHash,
      contextFingerprint: captured.fingerprint,
    },
  };
  return { requestId, payload, stored };
}

export function requestEnvelope(payload, requestPath, state = {}, batchIndex) {
  payload = continuationReviewPayload(payload, state, batchIndex);
  let summary = "Semantic evaluation is ready for assessment";
  if (payload.missingContext.length) {
    summary = "Semantic evaluation awaits required context";
  }
  if (payload.continuation) {
    summary =
      payload.continuation.phase === "batch"
        ? "Semantic continuation awaits a batch checkpoint; the whole review remains pending"
        : "Semantic continuation awaits the final whole-scope assessment";
  }

  return {
    id: payload.check.id,
    status: "PENDING",
    summary,
    ...(payload.missingContext.length ? { evidence: payload.missingContext.join("; ") } : {}),
    reviewRequest: { ...payload, path: requestPath },
  };
}

export function persistCapturedReview({
  cacheDirectory,
  stateKey,
  stored,
  previous,
  previousResult,
  oneShotAssessment,
}) {
  const { createdAt, renewalReason } = stored.diagnostics;
  let reviewHistory;
  if (previous && renewalReason !== "fresh-preparation") {
    const { stored: previousStored, currentState, requestPath } = previous;
    const payload = previousStored?.payload;
    let view;
    if (payload) {
      // A plain packet's delivery receipt already knows its size and page count.
      if (!payload.continuation && currentState.pagePresentation) {
        view = currentState.pagePresentation;
      } else {
        view = paginateSemanticReview(requestEnvelope(payload, requestPath, currentState));
      }
    }
    reviewHistory = retainReviewPredecessor({ payload, state: currentState, activeView: view, renewedAt: createdAt });
    if (payload && sameDiagnosticDelivery(payload.scope.automatic, stored.payload.scope.automatic)) {
      reviewHistory.matchingPredecessors = Math.min(
        reviewHistory.predecessors.length,
        1 + (currentState.reviewHistory?.matchingPredecessors ?? 0),
      );
    }
  }

  return persistRequest(cacheDirectory, stateKey, stored, { previousResult, reviewHistory, oneShotAssessment });
}

export function matchesRetainedVerdict(result, checkId, requestId) {
  return (
    result?.id === checkId &&
    result.evaluation?.mode === "agentic" &&
    result.evaluation.requestId === requestId &&
    isSemanticVerdict(result.status)
  );
}

function retainedFinalResult(result, checkId, requestId) {
  if (!matchesRetainedVerdict(result, checkId, requestId)) {
    throw new Error("completed semantic request has no retained final result; prepare fresh verification");
  }

  return result;
}

async function historicalReview(target) {
  const history = await readHistoricalRequest(target);
  if (history === undefined) {
    return undefined;
  }

  const { result, supersededBy, reason } = history;
  let summary = "Historical assessment only; this BLOCKED review was superseded by new pinned evidence";
  if (reason === "fresh-preparation") {
    summary = "Historical assessment only; an explicit fresh reassessment replaced this request";
  }

  return {
    id: target.checkId,
    status: "SUPERSEDED",
    summary,
    historicalResult: retainedFinalResult(result, target.checkId, target.requestId),
    evaluation: { mode: "agentic", requestId: target.requestId, supersededBy },
  };
}

export function samePinnedDelivery(previous, next) {
  return (
    previous?.reviewScope !== undefined &&
    previous.reviewScope === next?.reviewScope &&
    previous.baseRef === next.baseRef &&
    previous.baseCommit === next.baseCommit &&
    previous.mergeBaseCommit === next.mergeBaseCommit &&
    previous.comparisonCommit === next.comparisonCommit &&
    previous.headCommit === next.headCommit
  );
}

function sameDiagnosticDelivery(before, after) {
  if (!before?.delivery && !after?.delivery) return true;

  return (
    samePinnedDelivery(before?.delivery, after?.delivery) &&
    isDeepStrictEqual(before?.tipReviewTarget, after?.tipReviewTarget) &&
    isDeepStrictEqual(before?.priorEvidenceTarget, after?.priorEvidenceTarget)
  );
}

async function reconcileAutomaticScope(target, current, { explicitSupport, exact }) {
  const { payload, runtime } = current.stored;
  const automatic = payload.scope.automatic;
  if (!automatic) return undefined;
  if (payload.scope.repositoryRoot !== target.repositoryRoot) {
    throw new Error("request project root no longer matches the active project");
  }

  const delivery = await captureDeliveryScope({
    repositoryRoot: target.repositoryRoot,
    baseRef: automatic.delivery.baseRef,
    candidatePaths: automatic.delivery.candidatePaths,
    wholeFilePaths: automatic.delivery.wholeFilePaths,
    reviewScope: automatic.delivery.reviewScope,
  });
  if (automatic.tipReviewTarget && delivery.headCommit !== automatic.tipReviewTarget.headCommit) {
    return {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: "The confirmed GitHub tip review no longer matches the checkout HEAD",
      evaluation: { mode: "agentic", requestId: target.requestId },
    };
  }

  let viewedPaths;
  if (
    delivery.reviewScope === "commit" &&
    automatic.viewedPaths &&
    delivery.baseCommit === automatic.delivery.baseCommit &&
    delivery.headCommit === automatic.delivery.headCommit
  ) {
    // The request stores only paths it actually skipped, on the captured revisions.
    viewedPaths = new Set(automatic.viewedPaths);
  }
  const plan = await discoverAutomaticVerification({
    repositoryRoot: target.repositoryRoot,
    changedPaths: delivery.changedPaths,
    packageDirectory: automatic.packageDirectory,
    isDelivery: true,
    reviewScope: delivery.reviewScope,
    viewedPaths,
  });
  const selection = plan.selections.find(({ check }) => check.id === target.checkId);
  const blockers = [...plan.results, ...(selection?.skippedResults ?? [])].filter(
    (result) => result.status === "BLOCKED",
  );
  if (blockers.length) {
    throw new Error(
      blockers
        .map((result) => `${result.id}: ${result.summary}${result.evidence ? `: ${result.evidence}` : ""}`)
        .join("; "),
    );
  }
  if (!selection?.matches.length) {
    return {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: "The automatic check no longer applies to the current delivery scope",
      evaluation: { mode: "agentic", requestId: target.requestId },
    };
  }
  if (selection.check.mode !== "agentic") {
    throw new Error(
      "the current provider now declares a deterministic check; rerun automatic verification against the delivery base",
    );
  }

  const changedPaths = [...new Set(selection.matches.map((match) => match.path))].sort();
  const sameScope =
    JSON.stringify(delivery) === JSON.stringify(automatic.delivery) &&
    JSON.stringify(changedPaths) === JSON.stringify(payload.scope.changedPaths) &&
    selection.check.manifestPath === runtime.manifestPath;
  if (sameScope) {
    try {
      current.definition = await validateFreshness({
        checkId: target.checkId,
        repositoryRoot: target.repositoryRoot,
        stored: current.stored,
      });
      return undefined;
    } catch (error) {
      if (explicitSupport || exact) {
        throw error;
      }
      // Integrity was checked before this call. Changed evidence needs a new
      // request, never the old assessment or its page-completion receipts.
    }
  }
  if (exact) {
    throw new Error("captured automatic delivery scope changed; prepare a fresh request");
  }
  if (explicitSupport) {
    throw new Error(`${explicitSupport} must use the current request's original delivery scope and pinned revisions`);
  }

  // Older automatic captures may have enrolled source without user authorization.
  const retainedScope = payload.context.sourceInventory.scope === "delivery" ? payload.scope : undefined;
  const retainPinnedSupport =
    samePinnedDelivery(automatic.delivery, delivery) && isDeepStrictEqual(changedPaths, payload.scope.changedPaths);
  const captured = await captureRequest({
    check: selection.check,
    repositoryRoot: target.repositoryRoot,
    changedPaths,
    contextPaths: retainedScope?.contextPaths ?? [],
    callerContextPaths: retainedScope?.callerContextPaths,
    externalContextPaths:
      delivery.reviewScope !== undefined && !retainPinnedSupport ? undefined : retainedScope?.externalContextPaths,
    pinnedSupportSelectors: retainPinnedSupport ? retainedPinnedSupport(retainedScope) : undefined,
    previousContext: previousSourceContext(payload),
    maxSourceBytes: payload.scope.maxSourceBytes,
    maxContextPaths: payload.scope.maxContextPaths,
    sourceRecovery: payload.scope.sourceRecovery,
    continuation: Boolean(payload.continuation),
    automaticScope: {
      packageDirectory: plan.packageDirectory,
      delivery,
      ...(automatic.tipReviewTarget ? { tipReviewTarget: automatic.tipReviewTarget } : {}),
      ...(selection.viewedPaths ? { viewedPaths: selection.viewedPaths } : {}),
    },
    selectionReason: current.stored.diagnostics?.selectionReason,
    renewalReason: sameScope ? "evidence-or-provider-changed" : "delivery-scope-changed",
    previousRequestId: payload.requestId,
  });
  const requestPath = await persistCapturedReview({ ...target, stored: captured.stored, previous: current });
  return {
    ...requestEnvelope(captured.payload, requestPath),
    evaluation: { mode: "agentic", requestId: target.requestId, supersededBy: captured.requestId },
  };
}

// Capture the selected file and exact request before the caller projects the public report.
export function repositoryReviewIdentity(file, { id, status, evaluation, reviewRequest }) {
  if (status === "PENDING" && reviewRequest) return { id, status, file, requestId: reviewRequest.requestId };
  if (evaluation?.mode === "agentic" && (status === "PASS" || status === "FAIL")) {
    return { id, status, file, requestId: evaluation.requestId };
  }
}

export async function confirmRepositoryReview(cwd, { id, status, file, requestId }) {
  try {
    const requestPath = await selectedRequestPath(cwd, id, requestId, file);
    const target = await loadRequestForOperation({ cwd, requestPath });
    return await withCheckLock(
      target.cacheDirectory,
      target.stateKey,
      async () => {
        const { result } = await reconcileRequest(target, { exact: true });
        if (!result) return status === "PENDING" ? undefined : obsoleteVerificationResult(id);
        if (result.status !== status) return result;
      },
      { recordTiming: false },
    );
  } catch (error) {
    return requestBlock(id, error);
  }
}

export async function reconcileRequest(
  target,
  { explicitSupport, externalRequested, showHistorical = false, exact = false } = {},
) {
  const currentState = await readCurrentState(target.cacheDirectory, target.stateKey);
  const isCurrent = currentState?.requestId === target.requestId;
  if (!isCurrent && showHistorical) {
    const result = await historicalReview(target);
    if (result) {
      return { result };
    }
  }
  if (!currentState) {
    throw new MissingSemanticRequestState();
  }
  if (!isCurrent && exact) {
    return {
      result: {
        id: target.checkId,
        status: "SUPERSEDED",
        summary: "The exact semantic request was replaced; no assessment was accepted for it",
        evaluation: { mode: "agentic", requestId: target.requestId, supersededBy: currentState.requestId },
      },
    };
  }
  const current = await readStoredRequest(target.cacheDirectory, target.checkId, currentState.requestId, {
    requireCurrent: false,
    observedState: currentState,
    stateKey: target.stateKey,
  });
  if (exact && !isDeepStrictEqual(current.stored.payload.generation, GENERATION)) {
    throw new Error("semantic request belongs to another verifier generation");
  }
  if (externalRequested && current.stored.payload.scope.automatic?.delivery?.reviewScope !== undefined) {
    explicitSupport = "--external-context";
  }
  if (!isCurrent && explicitSupport) {
    return {
      result: {
        id: target.checkId,
        status: "SUPERSEDED",
        summary: `${explicitSupport === "surrounding lines" ? "Surrounding lines" : explicitSupport} cannot renew an obsolete request; review the current request first`,
        evaluation: { mode: "agentic", requestId: target.requestId },
      },
    };
  }

  const fileSupport =
    current.stored.payload.scope.supportHeadCommit &&
    ["--supporting-range", "--find-support"].includes(explicitSupport);
  if (explicitSupport && !fileSupport && current.stored.payload.scope.automatic?.delivery?.reviewScope === undefined) {
    throw new Error(`${explicitSupport} can only be used with a commit or final hunk review`);
  }
  if (!isCurrent && !(await replacementCoversReviewScope(target, current.stored.payload.scope.automatic))) {
    return {
      result: {
        id: target.checkId,
        status: "SUPERSEDED",
        summary: "Obsolete semantic operation skipped; the current request has a different review scope",
        evaluation: { mode: "agentic", requestId: target.requestId },
      },
    };
  }
  const automaticResult = await reconcileAutomaticScope(target, current, { explicitSupport, exact });
  if (automaticResult) return { result: automaticResult };
  if (!current.stored.payload.scope.automatic) {
    current.definition = await validateFreshness({
      checkId: target.checkId,
      repositoryRoot: target.repositoryRoot,
      stored: current.stored,
    });
  }
  if (isCurrent) {
    const finalResult = currentState.consumed
      ? retainedFinalResult(currentState.finalResult, target.checkId, target.requestId)
      : undefined;
    if (!finalResult || (explicitSupport && finalResult.status === "BLOCKED")) {
      return { ...current, finalResult };
    }

    return { ...current, result: finalResult };
  }

  const evaluation = {
    mode: "agentic",
    requestId: target.requestId,
    supersededBy: currentState.requestId,
  };
  if (currentState.consumed) {
    return {
      result: {
        id: target.checkId,
        status: "SUPERSEDED",
        summary: "Obsolete semantic operation skipped; the current request has already been assessed",
        evaluation,
      },
    };
  }

  return {
    result: {
      ...requestEnvelope(current.stored.payload, current.requestPath, currentState),
      evaluation,
    },
  };
}

async function replacementCoversReviewScope(target, currentAutomatic) {
  // A stale file is not evidence. Read it only to prevent redirecting the old handle to a different or narrower scope.
  try {
    const { payload } = JSON.parse(await readFile(target.absoluteRequestPath, "utf8"));
    if (payload?.requestId !== target.requestId || payload?.check?.id !== target.checkId) {
      return false;
    }

    const previousAutomatic = payload.scope.automatic;
    const previousDelivery = previousAutomatic?.delivery;
    const currentDelivery = currentAutomatic?.delivery;
    if (previousDelivery?.reviewScope !== currentDelivery?.reviewScope) {
      return false;
    }
    if (!isDeepStrictEqual(previousAutomatic?.tipReviewTarget, currentAutomatic?.tipReviewTarget)) {
      return false;
    }

    if (!currentAutomatic?.viewedPaths) {
      return true;
    }
    if (
      previousDelivery?.baseCommit !== currentDelivery.baseCommit ||
      previousDelivery?.headCommit !== currentDelivery.headCommit
    ) {
      return false;
    }

    const previouslySkipped = new Set(previousAutomatic.viewedPaths);
    return currentAutomatic.viewedPaths.every((path) => previouslySkipped.has(path));
  } catch {
    return false;
  }
}
