import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import { loadSemanticContract } from "#root/omp-plugin/semantic-contracts.js";
import { discoverAutomaticVerification } from "#root/omp-plugin/verification-catalog.js";
import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { automaticEvidenceScope, deliveryFindingMode } from "#root/omp-plugin/finding-scope.js";
import { finalAssessmentResult, isSemanticVerdict, normalizeSemanticAssessment, validSemanticText } from "#root/omp-plugin/semantic-assessment.js";
import { captureSemanticContext, validateContextPathLimit, validateSourceByteLimit } from "#root/omp-plugin/semantic-context.js";
import { semanticContextMissing } from "#root/omp-plugin/semantic-context-missing.js";
import { pinnedSupportScope, requestedPinnedSupport, retainedPinnedSupport } from "#root/omp-plugin/semantic-pinned-support.js";
import { requireAdmittedPinnedSupport, requireNewExternalEvidence } from "#root/omp-plugin/semantic-support-admission.js";
import { captureSemanticContinuation, requestRenewalReason, validateSemanticContinuation } from "#root/omp-plugin/semantic-continuation.js";
import { continuationBatch, continuationReviewPayload } from "#root/omp-plugin/semantic-continuation-review.js";
import { preparationReason, retainReviewPredecessor, retireReviewPacket, reviewLineage, reviewTiming } from "#root/omp-plugin/semantic-review-diagnostics.js";
import { buildSemanticReviewPage, paginateSemanticReview } from "#root/omp-plugin/semantic-review-pages.js";
import { matchPriorAssessment, priorAssessmentResultHash } from "#root/omp-plugin/semantic-prior-assessment.js";
import { tryClaimRequestLease } from "#root/omp-plugin/file-lease.js";
import { currentVerificationRestart } from "#root/omp-plugin/verification-restart.js";
import { waivedVerificationResult } from "#root/omp-plugin/waived-verification-result.js";
import { blocked, MissingSemanticRequestState, requestBlock, reviewRequestBlock } from "#root/omp-plugin/semantic-request-errors.js";
import {
  GENERATION,
  InvalidSemanticRequestFilename,
  loadRequestForOperation,
  persistRequest,
  previousRequest,
  readCurrentState,
  readHistoricalRequest,
  readRequiredCurrentState,
  readStoredRequest,
  requestCacheRoot,
  withCheckLock,
  writeCurrentState,
} from "#root/omp-plugin/semantic-request-store.js";

export { InvalidSemanticRequestFilename };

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

async function currentDefinition(check) {
  let manifestContents;
  try {
    manifestContents = await readFile(check.manifestPath, "utf8");
  } catch (error) {
    throw new Error(`plugin manifest is unavailable: ${error.message}`, { cause: error });
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestContents);
  } catch (error) {
    throw new Error(`plugin manifest is not valid JSON: ${error.message}`, { cause: error });
  }
  const entries = manifest?.omp?.verifications;
  const entry = Array.isArray(entries) ? entries.find(candidate => candidate?.id === check.id) : undefined;
  if (!entry || entry.mode !== "agentic") throw new Error("plugin manifest no longer declares this agentic check");

  const packageName = typeof manifest.name === "string" && manifest.name ? manifest.name : check.packageName;
  const contract = await loadSemanticContract({
    checkId: check.id,
    packageName,
    packageVersion: typeof manifest.version === "string" ? manifest.version : undefined,
    packagePath: check.packagePath,
    contractReference: entry.contract,
  });
  const label = validSemanticText(entry.label, "label");
  const description = validSemanticText(entry.description, "description");
  const manifestHash = createHash("sha256").update(manifestContents).digest("hex");
  return {
    label,
    description,
    manifestHash,
    contract,
  };
}

function previousSourceContext(payload) {
  if (!payload?.continuation) return payload?.context;
  return {
    ...payload.context,
    changedCode: payload.continuation.batches.flatMap(batch => batch.context.changedCode),
    changedCodeCoverage: payload.continuation.batches.flatMap(batch => batch.context.changedCodeCoverage ?? []),
  };
}

async function captureRequest({
  check,
  repositoryRoot,
  changedPaths,
  contextPaths,
  callerContextPaths = [],
  externalContextPaths = [],
  pinnedSupportSelectors = [],
  previousContext,
  maxSourceBytes,
  maxContextPaths,
  sourceRecovery,
  automaticScope,
  continuation = false,
  selectionReason,
  renewalReason = "initial",
  previousRequestId,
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
    previousContext,
    maxSourceBytes: sourceByteLimit,
    maxContextPaths,
    sourceRecovery,
    delivery: automaticScope?.delivery,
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
      maxSourceBytes: sourceByteLimit,
      ...(maxContextPaths === undefined ? {} : {
        maxContextPaths,
      }),
      ...(sourceRecovery ? { sourceRecovery: { ...sourceRecovery } } : {}),
      ...(automaticScope ? { automatic: automaticScope } : {}),
    },
    context: captured.context,
    missingContext,
  };
  if (continuation) {
    payload.continuation = await captureSemanticContinuation({
      repositoryRoot,
      changedPaths: payload.scope.changedPaths,
      contextPaths,
      callerContextPaths,
      externalContextPaths,
      pinnedSupportSelectors,
      externalSnapshot: captured.context.externalContext,
      previousContext,
      maxSourceBytes: sourceByteLimit,
      maxContextPaths,
      sourceRecovery,
      automaticScope,
    }, definition.contract.requiredContext);
  }
  const stored = {
    payload,
    diagnostics: {
      createdAt,
      captureMs: performance.now() - captureStartedAt,
      selectionReason: selectionReason === undefined ? (automaticScope ? "automatic-normal" : "explicit-check")
        : SELECTION_REASONS.has(selectionReason) ? selectionReason : "unrecorded",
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

function requestEnvelope(payload, requestPath, state = {}, batchIndex) {
  payload = continuationReviewPayload(payload, state, batchIndex);
  let summary = "Semantic evaluation is ready for assessment";
  if (payload.missingContext.length) {
    summary = "Semantic evaluation awaits required context";
  }
  if (payload.continuation) {
    summary = payload.continuation.phase === "batch"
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

function persistCapturedReview({ cacheDirectory, checkId, stored, previous, previousResult }) {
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
  }

  return persistRequest(cacheDirectory, checkId, stored, { previousResult, reviewHistory });
}

function matchesRetainedVerdict(result, checkId, requestId) {
  return result?.id === checkId && result.evaluation?.mode === "agentic"
    && result.evaluation.requestId === requestId && isSemanticVerdict(result.status);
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

export async function readCheckpointHandoffTarget({ cwd, requestPath }) {
  const target = await loadRequestForOperation({
    cwd,
    requestPath,
  });
  const { stored, currentState } = await readStoredRequest(target.cacheDirectory, target.checkId, target.requestId);
  if (!stored.payload.continuation || !Object.keys(currentState.batchAssessments ?? {}).length) {
    throw new Error("A fresh reviewer handoff requires an accepted batch checkpoint on the current continuation");
  }

  return {
    requestId: target.requestId,
    requestPath: target.absoluteRequestPath,
    repositoryRoot: target.repositoryRoot,
    delivery: stored.payload.scope.automatic?.delivery,
  };
}

async function validateFreshness({ checkId, repositoryRoot, stored }) {
  const { payload, runtime } = stored;
  const delivery = payload.scope.automatic?.delivery;
  if (payload.scope.findingMode !== deliveryFindingMode(delivery, payload.scope.changedPaths)) {
    throw new Error("request predates current finding attribution; prepare fresh verification with the complete current scope");
  }
  // Older stored requests have no source cap and retain their original fingerprint shape.
  const usesLegacySourceLimit = payload.scope.maxSourceBytes === undefined;
  const sourceByteLimit = validateSourceByteLimit(payload.scope.maxSourceBytes);
  if (payload.scope.repositoryRoot !== repositoryRoot) throw new Error("request project root no longer matches the active project");
  const check = {
    id: checkId,
    packageName: payload.standard.sourceDetails.package,
    packagePath: runtime.packagePath,
    manifestPath: runtime.manifestPath,
  };
  const definition = await currentDefinition(check);
  if (definition.manifestHash !== runtime.manifestHash
    || definition.contract.contractHash !== runtime.contractHash
    || definition.contract.sourceHash !== runtime.sourceHash) {
    throw new Error("supplied standard or provider manifest changed after the request was prepared");
  }

  const captured = await captureSemanticContext({
    repositoryRoot,
    changedPaths: payload.scope.changedPaths,
    contextPaths: payload.scope.contextPaths,
    callerContextPaths: payload.scope.callerContextPaths,
    externalContextPaths: payload.scope.externalContextPaths,
    pinnedSupportSelectors: retainedPinnedSupport(payload.scope),
    externalSnapshot: payload.context.externalContext,
    previousContext: previousSourceContext(payload),
    maxSourceBytes: sourceByteLimit,
    maxContextPaths: payload.scope.maxContextPaths,
    sourceRecovery: payload.scope.sourceRecovery,
    legacyRequest: usesLegacySourceLimit,
    delivery,
  });
  if (captured.fingerprint !== runtime.contextFingerprint || captured.fingerprint !== payload.context.fingerprint) {
    throw new Error("captured source or project context changed after the request was prepared");
  }
  if (payload.priorAssessment && JSON.stringify(captured.context) !== JSON.stringify(payload.context)) {
    throw new Error("captured inputs for the prior assessment changed; prepare fresh verification");
  }
  if (usesLegacySourceLimit) {
    payload.scope.maxSourceBytes = sourceByteLimit;
    payload.context.evidenceBudget.maxSourceBytes = sourceByteLimit;
  }
  if (payload.continuation) await validateSemanticContinuation(payload);
}

function samePinnedDelivery(previous, next) {
  return previous?.reviewScope !== undefined && previous.reviewScope === next?.reviewScope
    && previous.baseRef === next.baseRef && previous.baseCommit === next.baseCommit
    && previous.mergeBaseCommit === next.mergeBaseCommit && previous.comparisonCommit === next.comparisonCommit
    && previous.headCommit === next.headCommit;
}

async function reconcileAutomaticScope(target, current, { explicitSupport }) {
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
  if (delivery.reviewScope === "commit" && automatic.viewedPaths
    && delivery.baseCommit === automatic.delivery.baseCommit && delivery.headCommit === automatic.delivery.headCommit) {
    // The request stores only paths it actually skipped, on the captured revisions.
    viewedPaths = new Set(automatic.viewedPaths);
  }
  const plan = await discoverAutomaticVerification({
    repositoryRoot: target.repositoryRoot,
    changedPaths: delivery.changedPaths,
    packageDirectory: automatic.packageDirectory,
    workLevel: automatic.workLevel,
    isDelivery: true,
    reviewScope: delivery.reviewScope,
    viewedPaths,
  });
  const selection = plan.selections.find(({ check }) => check.id === target.checkId);
  const blockers = [...plan.results, ...(selection?.skippedResults ?? [])].filter(result => result.status === "BLOCKED");
  if (blockers.length) {
    throw new Error(blockers.map(result => `${result.id}: ${result.summary}${result.evidence ? `: ${result.evidence}` : ""}`).join("; "));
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
    throw new Error("the current provider now declares a deterministic check; rerun automatic verification against the delivery base");
  }

  const changedPaths = [...new Set(selection.matches.map(match => match.path))].sort();
  const sameScope = JSON.stringify(delivery) === JSON.stringify(automatic.delivery)
    && JSON.stringify(changedPaths) === JSON.stringify(payload.scope.changedPaths)
    && selection.check.manifestPath === runtime.manifestPath;
  if (sameScope) {
    try {
      await validateFreshness({ checkId: target.checkId, repositoryRoot: target.repositoryRoot, stored: current.stored });
      return undefined;
    } catch (error) {
      if (explicitSupport) {
        throw error;
      }
      // Integrity was checked before this call. Changed evidence needs a new
      // request, never the old assessment or its page-completion receipts.
    }
  }
  if (explicitSupport) {
    throw new Error(`${explicitSupport} must use the current request's original delivery scope and pinned revisions`);
  }

  // Older automatic captures may have enrolled source without user authorization.
  const retainedScope = payload.context.sourceInventory.scope === "delivery" ? payload.scope : undefined;
  const retainPinnedSupport = samePinnedDelivery(automatic.delivery, delivery)
    && isDeepStrictEqual(changedPaths, payload.scope.changedPaths);
  const captured = await captureRequest({
    check: selection.check,
    repositoryRoot: target.repositoryRoot,
    changedPaths,
    contextPaths: retainedScope?.contextPaths ?? [],
    callerContextPaths: retainedScope?.callerContextPaths,
    externalContextPaths: delivery.reviewScope !== undefined && !retainPinnedSupport ? undefined : retainedScope?.externalContextPaths,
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
      ...(automatic.workLevel ? { workLevel: automatic.workLevel } : {}),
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

async function reconcileRequest(target, { explicitSupport, externalRequested, showHistorical = false } = {}) {
  const currentState = await readCurrentState(target.cacheDirectory, target.checkId);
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
  const current = await readStoredRequest(target.cacheDirectory, target.checkId, currentState.requestId, {
    requireCurrent: false,
  });
  if (externalRequested && current.stored.payload.scope.automatic?.delivery?.reviewScope !== undefined) {
    explicitSupport = "--external-context";
  }
  if (!isCurrent && explicitSupport) {
    return { result: {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: `${explicitSupport === "surrounding lines" ? "Surrounding lines" : explicitSupport} cannot renew an obsolete request; review the current request first`,
      evaluation: { mode: "agentic", requestId: target.requestId },
    } };
  }

  if (explicitSupport && current.stored.payload.scope.automatic?.delivery?.reviewScope === undefined) {
    throw new Error(`${explicitSupport} can only be used with a commit or final hunk review`);
  }
  if (!isCurrent && !(await replacementCoversReviewScope(target, current.stored.payload.scope.automatic))) {
    return { result: {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: "Obsolete semantic operation skipped; the current request has a different review scope",
      evaluation: { mode: "agentic", requestId: target.requestId },
    } };
  }
  const automaticResult = await reconcileAutomaticScope(target, current, { explicitSupport });
  if (automaticResult) return { result: automaticResult };
  if (!current.stored.payload.scope.automatic) {
    await validateFreshness({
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

    return { result: finalResult };
  }

  const evaluation = {
    mode: "agentic",
    requestId: target.requestId,
    supersededBy: currentState.requestId,
  };
  if (currentState.consumed) {
    return { result: {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: "Obsolete semantic operation skipped; the current request has already been assessed",
      evaluation,
    } };
  }

  return { result: {
    ...requestEnvelope(current.stored.payload, current.requestPath, currentState),
    evaluation,
  } };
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
    if (previousDelivery?.baseCommit !== currentDelivery.baseCommit || previousDelivery?.headCommit !== currentDelivery.headCommit) {
      return false;
    }

    const previouslySkipped = new Set(previousAutomatic.viewedPaths);
    return currentAutomatic.viewedPaths.every(path => previouslySkipped.has(path));
  } catch {
    return false;
  }
}

async function reusableResult({ cacheDirectory, check, repositoryRoot, changedPaths, contextPaths, maxSourceBytes, sourceRecovery, automaticScope, restartId, reuseExisting }) {
  try {
    const state = await readCurrentState(cacheDirectory, check.id);
    if (!state?.requestId) return undefined;
    if (!reuseExisting && state.requestId !== restartId) {
      return undefined;
    }

    const { stored, requestPath } = await readStoredRequest(cacheDirectory, check.id, state.requestId, {
      requireCurrent: false,
    });
    const { payload, runtime } = stored;
    const result = state.finalResult;
    if (state.consumed && !matchesRetainedVerdict(result, check.id, state.requestId)) return undefined;

    const selectedPaths = [...new Set(changedPaths)].sort();
    if (payload.scope.repositoryRoot !== repositoryRoot
      || !isDeepStrictEqual(payload.generation, GENERATION)
      || runtime.manifestPath !== check.manifestPath || runtime.packagePath !== check.packagePath
      || !isDeepStrictEqual(payload.scope.changedPaths, selectedPaths)
      || !contextPaths.every(selector => payload.scope.contextPaths.includes(selector))
      || payload.scope.maxSourceBytes !== maxSourceBytes
      || !isDeepStrictEqual(payload.scope.sourceRecovery, sourceRecovery)
      || !isDeepStrictEqual(payload.scope.automatic?.viewedPaths, automaticScope?.viewedPaths)
      || !isDeepStrictEqual(payload.scope.automatic?.priorEvidenceTarget, automaticScope?.priorEvidenceTarget)
      || !isDeepStrictEqual(payload.scope.automatic?.tipReviewTarget, automaticScope?.tipReviewTarget)
      || !isDeepStrictEqual(automaticEvidenceScope(payload.scope.automatic, selectedPaths), automaticEvidenceScope(automaticScope, selectedPaths))) {
      return undefined;
    }

    // Validate the whole capture, including selectors enrolled during review.
    // A narrower automatic invocation must not silently discard material evidence.
    await validateFreshness({ checkId: check.id, repositoryRoot, stored });
    if (state.consumed) {
      return { ...result, evaluation: { ...result.evaluation, reused: true } };
    }

    const pending = requestEnvelope(payload, requestPath, state);
    if (restartId === state.requestId) {
      const view = paginateSemanticReview(pending);
      const { nextPage } = reviewPageProgress(view, state);
      pending.reviewProgress = {
        nextPage: nextPage ?? (view.count - 1),
      };
    }
    return pending;
  } catch {
    // Missing, damaged, or stale prior proof is not an execution failure.
    // Normal capture below must establish a fresh request instead.
    return undefined;
  }
}

export async function prepareSemanticEvaluation({
  check,
  cwd,
  changedPaths = [],
  repositoryRoot = cwd,
  contextPaths = [],
  maxSourceBytes,
  sourceRecovery,
  automaticScope,
  fresh = false,
  reuseExisting: allowReuse = false,
  selectionReason,
}) {
  if (!check || check.mode !== "agentic" || !check.manifestPath || !check.packagePath) {
    return blocked(check?.id || "semantic-evaluation", "Semantic verification check is not supported by this runtime");
  }

  try {
    const sourceByteLimit = validateSourceByteLimit(maxSourceBytes);
    const root = await realpath(repositoryRoot);
    const cacheDirectory = await requestCacheRoot(root);
    return await withCheckLock(cacheDirectory, check.id, async () => {
      const reuseExisting = allowReuse && !fresh;
      const restart = currentVerificationRestart();
      const key = `semantic:${check.id}`;
      const restartId = await restart?.read(key);
      if (reuseExisting || typeof restartId === "string") {
        const accepted = await reusableResult({
          cacheDirectory, check, repositoryRoot: root, changedPaths, contextPaths,
          maxSourceBytes: sourceByteLimit, sourceRecovery, automaticScope,
          restartId,
          reuseExisting,
        });
        if (accepted) {
          if (accepted.reviewRequest) {
            await restart?.save(key, accepted.reviewRequest.requestId);
          }
          return accepted;
        }
      }
      const previousCapture = await previousRequest(cacheDirectory, check.id);
      const previous = previousCapture?.stored;
      const previousState = previousCapture?.currentState;
      const previousDelivery = previous?.payload.scope.automatic?.delivery;
      const delivery = automaticScope?.delivery;
      const isSameReview = previous?.payload.scope.repositoryRoot === root
        && previous.runtime.manifestPath === check.manifestPath && previous.runtime.packagePath === check.packagePath
        && Boolean(previousDelivery) === Boolean(delivery)
        && previousDelivery?.baseRef === delivery?.baseRef
        && isDeepStrictEqual(previous.payload.scope.automatic?.tipReviewTarget, automaticScope?.tipReviewTarget)
        && previousDelivery?.reviewScope === delivery?.reviewScope;
      const isSameEvidenceScope = isSameReview
        && previousDelivery?.mergeBaseCommit === delivery?.mergeBaseCommit
        && previousDelivery?.comparisonCommit === delivery?.comparisonCommit
        && isDeepStrictEqual(previous.payload.scope.changedPaths, [...new Set(changedPaths)].sort());
      // Repeat automatic committed reviews retain requested support across
      // revisions, but must revalidate its membership and recapture its hunks.
      const hasRetainedSupportingHunks = isSameReview && delivery?.reviewScope !== undefined
        && previous.payload.context.targetedContext?.some(record => record.source === "supporting-hunk" && !record.selector);
      const retainSelectors = reuseExisting && (isSameEvidenceScope || hasRetainedSupportingHunks)
        && (!automaticScope || previous.payload.context.sourceInventory.scope === "delivery");
      const retainedScope = retainSelectors ? previous.payload.scope : undefined;
      const retainPinnedSupport = samePinnedDelivery(previousDelivery, delivery) && isSameEvidenceScope;
      const result = await captureRequest({
        check,
        repositoryRoot: root,
        changedPaths,
        contextPaths: [...new Set([...(retainedScope?.contextPaths ?? []), ...contextPaths])],
        callerContextPaths: retainedScope?.callerContextPaths,
        externalContextPaths: delivery?.reviewScope !== undefined && !retainPinnedSupport ? undefined : retainedScope?.externalContextPaths,
        pinnedSupportSelectors: retainPinnedSupport ? retainedPinnedSupport(retainedScope) : undefined,
        previousContext: previousSourceContext(previous?.payload),
        maxSourceBytes: sourceByteLimit,
        maxContextPaths: retainedScope?.maxContextPaths,
        sourceRecovery,
        automaticScope,
        continuation: (isSameEvidenceScope || retainSelectors) && Boolean(previous?.payload.continuation),
        selectionReason,
        renewalReason: preparationReason(previousCapture, automaticScope, reuseExisting),
        previousRequestId: previousState?.requestId,
      });
      if (automaticScope?.priorEvidenceTarget && previous) {
        const priorAssessment = await matchPriorAssessment(previousCapture, result.stored);
        if (priorAssessment) {
          result.payload.priorAssessment = priorAssessment;
        }
      }
      let previousResult;
      if (fresh && delivery?.reviewScope === "commit" && isSameEvidenceScope && previousState.consumed
        && isDeepStrictEqual(previous.payload.scope.automatic, result.payload.scope.automatic)
        && matchesRetainedVerdict(previousState.finalResult, check.id, previousState.requestId)) {
        previousResult = previousState.finalResult;
      }

      const requestPath = await persistCapturedReview({
        cacheDirectory, checkId: check.id, stored: result.stored, previous: previousCapture, previousResult,
      });
      await restart?.save(key, result.requestId);
      return requestEnvelope(result.payload, requestPath);
    });
  } catch (error) {
    return requestBlock(check.id, error);
  }
}

export async function readSemanticEvaluation({
  cwd,
  requestPath,
  contextPaths = [],
  callerContextPaths = [],
  externalContextPaths = [],
  surroundingPaths = [],
  supportingRanges = [],
  removeContextPaths = [],
  continuation = false,
  batchIndex,
  maxContextPaths,
  resume = false,
  waiver,
}) {
  let target;
  try {
    target = await loadRequestForOperation({ cwd, requestPath });
  } catch (error) {
    if (error instanceof InvalidSemanticRequestFilename) {
      throw error;
    }

    return requestBlock(undefined, error);
  }

  if (target.checkId === waiver?.id) {
    return waivedVerificationResult(waiver);
  }

  try {
    return await withCheckLock(target.cacheDirectory, target.checkId, async () => {
      if (typeof resume !== "boolean") {
        throw new Error("resume must be a boolean");
      }
      const requestedSupport = requestedPinnedSupport(surroundingPaths, supportingRanges);
      const hasContextOptions = [contextPaths, callerContextPaths, externalContextPaths, requestedSupport, removeContextPaths]
        .some(paths => !Array.isArray(paths) || paths.length > 0);
      let explicitSupport;
      if (supportingRanges.length) {
        explicitSupport = "--supporting-range";
      } else if (surroundingPaths.length) {
        explicitSupport = "surrounding lines";
      }
      const hasReviewOptions = continuation || batchIndex !== undefined || maxContextPaths !== undefined || hasContextOptions;
      if (resume && hasReviewOptions) {
        throw new Error("resume cannot be combined with continuation renewal, batch selection, or context options");
      }

      const { result: reconciled, stored, currentState, finalResult } = await reconcileRequest(target, {
        explicitSupport,
        externalRequested: externalContextPaths.length > 0,
        showHistorical: !resume && !hasReviewOptions,
      });
      if (reconciled) {
        if (resume && reconciled.reviewRequest) {
          return {
            ...reconciled,
            reviewPage: buildSemanticReviewPage(reconciled),
          };
        }

        return reconciled;
      }
      if (resume) {
        const result = requestEnvelope(stored.payload, target.absoluteRequestPath, currentState);
        const view = paginateSemanticReview(result);
        const { nextPage } = reviewPageProgress(view, currentState);
        const pageIndex = nextPage ?? (view.count - 1);
        return {
          ...result,
          reviewPage: view.page(pageIndex),
        };
      }

      if (!Array.isArray(contextPaths)) throw new Error("contextPaths must be an array of project-relative paths");
      if (!Array.isArray(callerContextPaths)) throw new Error("callerContextPaths must be an array of project-relative paths");
      if (!Array.isArray(externalContextPaths)) throw new Error("externalContextPaths must be an array of pinned external selectors");
      if (!Array.isArray(removeContextPaths)) throw new Error("removeContextPaths must be an array of retained selectors");
      if (finalResult && (contextPaths.length || callerContextPaths.length
        || (externalContextPaths.length && stored.payload.scope.automatic?.delivery?.reviewScope === undefined)
        || removeContextPaths.length || maxContextPaths !== undefined || batchIndex !== undefined)) {
        throw new Error("renewing a completed BLOCKED request must preserve its context, budgets, and complete review scope");
      }

      const previousContextPaths = stored.payload.scope.contextPaths;
      const previousCallerContext = stored.payload.scope.callerContextPaths ?? [];
      const previousExternalContext = stored.payload.scope.externalContextPaths ?? [];
      const previousPinnedSupport = retainedPinnedSupport(stored.payload.scope);
      const retainedSelectors = new Set([
        ...previousContextPaths, ...previousCallerContext, ...previousExternalContext,
        ...previousPinnedSupport.map(({ selector }) => selector),
      ]);
      const removedSelectors = new Set(removeContextPaths);
      for (const selector of removedSelectors) {
        if (!retainedSelectors.has(selector)) throw new Error(`context selector is not retained: ${selector}`);
      }
      const additionalContextPaths = [...new Set([
        ...previousContextPaths.filter(selector => !removedSelectors.has(selector)),
        ...contextPaths,
      ])];
      const additionalCallerContext = [...new Set([
        ...previousCallerContext.filter(selector => !removedSelectors.has(selector)),
        ...callerContextPaths,
      ])];
      const additionalExternalContext = [...new Set([
        ...previousExternalContext.filter(selector => !removedSelectors.has(selector)),
        ...externalContextPaths,
      ])];
      const additionalPinnedSupport = previousPinnedSupport.filter(({ selector }) => !removedSelectors.has(selector));
      const newPinnedSelectors = [];
      for (const selection of requestedSupport) {
        if (additionalPinnedSupport.some(({ kind, selector }) => selection.kind === kind && selection.selector === selector)) {
          continue;
        }
        additionalPinnedSupport.push(selection);
        if (!previousPinnedSupport.some(({ kind, selector }) => selection.kind === kind && selection.selector === selector)) {
          newPinnedSelectors.push(selection);
        }
      }
      const requestedContextPathLimit = maxContextPaths === undefined ? stored.payload.scope.maxContextPaths : maxContextPaths;
      const contextPathLimit = validateContextPathLimit(requestedContextPathLimit);
      const hasLimitChange = maxContextPaths !== undefined && maxContextPaths !== stored.payload.scope.maxContextPaths;
      const hasContextChanges = removedSelectors.size > 0
        || additionalContextPaths.length !== previousContextPaths.length
        || additionalCallerContext.length !== previousCallerContext.length
        || additionalExternalContext.length !== previousExternalContext.length
        || newPinnedSelectors.length > 0;
      if (typeof continuation !== "boolean") throw new Error("continuation must be a boolean");
      if (batchIndex !== undefined && (continuation || hasContextChanges || hasLimitChange)) {
        throw new Error("batch selection cannot be combined with continuation renewal, context changes, or selector-limit changes");
      }
      const newExternalSelectors = externalContextPaths.filter(selector => !previousExternalContext.includes(selector));
      if (finalResult && !newPinnedSelectors.length && !newExternalSelectors.length) {
        return finalResult;
      }
      if (!hasContextChanges && !continuation && !hasLimitChange) {
        return requestEnvelope(stored.payload, target.absoluteRequestPath, currentState, batchIndex);
      }

      const check = {
        id: target.checkId,
        mode: "agentic",
        manifestPath: stored.runtime.manifestPath,
        packagePath: stored.runtime.packagePath,
        packageName: stored.payload.standard.sourceDetails.package,
      };
      const renewalReason = requestRenewalReason(newPinnedSelectors, hasLimitChange, hasContextChanges);
      let result;
      try {
        result = await captureRequest({
          check,
          repositoryRoot: target.repositoryRoot,
          changedPaths: stored.payload.scope.changedPaths,
          contextPaths: additionalContextPaths,
          callerContextPaths: additionalCallerContext,
          externalContextPaths: additionalExternalContext,
          pinnedSupportSelectors: additionalPinnedSupport,
          maxSourceBytes: stored.payload.scope.maxSourceBytes,
          maxContextPaths: maxContextPaths === undefined ? stored.payload.scope.maxContextPaths : contextPathLimit,
          sourceRecovery: stored.payload.scope.sourceRecovery,
          previousContext: previousSourceContext(stored.payload),
          automaticScope: stored.payload.scope.automatic,
          continuation: continuation || Boolean(stored.payload.continuation),
          selectionReason: stored.diagnostics?.selectionReason,
          renewalReason,
          previousRequestId: stored.payload.requestId,
        });
      } catch (error) {
        return reviewRequestBlock(target, error, supportingRanges);
      }

      if (newPinnedSelectors.length) {
        requireAdmittedPinnedSupport(stored.payload, result.payload, newPinnedSelectors, Boolean(finalResult));
      }
      if (finalResult && newExternalSelectors.length) {
        requireNewExternalEvidence(stored.payload, result.payload, newExternalSelectors);
      }
      const nextRequestPath = await persistCapturedReview({
        ...target,
        stored: result.stored,
        previous: { stored, currentState, requestPath: target.absoluteRequestPath },
        previousResult: finalResult,
      });
      const pending = requestEnvelope(result.payload, nextRequestPath);
      if (finalResult) {
        pending.evaluation = { mode: "agentic", requestId: target.requestId, supersededBy: result.requestId };
      }

      return pending;
    });
  } catch (error) {
    return requestBlock(target.checkId, error);
  }
}

export async function recordSemanticReviewPage({ cwd, page }) {
  if (!page || !Number.isSafeInteger(page.index) || !Number.isSafeInteger(page.count)
    || page.index < 0 || page.count < 1 || page.index >= page.count
    || !/^[a-f0-9]{64}$/.test(page.viewFingerprint)) {
    throw new Error("semantic review page identity is invalid");
  }

  const target = await loadRequestForOperation({ cwd, requestPath: page.path });
  if (page.requestId !== target.requestId) {
    throw new Error("semantic review page requestId does not match its request path");
  }

  await withCheckLock(target.cacheDirectory, target.checkId, async () => {
    const { currentState, stored } = await readStoredRequest(target.cacheDirectory, target.checkId, target.requestId);
    const isBatch = page.batchIndex !== undefined;
    if (isBatch) continuationBatch(stored.payload, page.batchIndex);
    const previous = isBatch ? currentState.batchPagePresentations?.[page.batchIndex] : currentState.pagePresentation;
    const sameView = previous?.viewFingerprint === page.viewFingerprint && previous.count === page.count;
    const deliveredPages = sameView ? previous.deliveredPages : [];

    const delivered = new Set(deliveredPages);
    delivered.add(page.index);
    const presentation = {
      viewFingerprint: page.viewFingerprint,
      count: page.count,
      deliveredPages: [...delivered].sort((left, right) => left - right),
      totalBytes: page.totalBytes,
      deliveries: (sameView ? previous.deliveries ?? deliveredPages.length : 0) + 1,
    };
    const nextState = { ...currentState };
    if (!sameView) {
      retireReviewPacket(nextState, previous);
    }
    if (isBatch) {
      nextState.batchPagePresentations = { ...currentState.batchPagePresentations, [page.batchIndex]: presentation };
    } else {
      nextState.pagePresentation = presentation;
    }
    await writeCurrentState(target.cacheDirectory, target.checkId, nextState);
  });
}

function reviewPageProgress(view, state) {
  const presentation = view.batchIndex === undefined
    ? state.pagePresentation
    : state.batchPagePresentations?.[view.batchIndex];
  const sameView = presentation?.viewFingerprint === view.viewFingerprint && presentation.count === view.count;
  const delivered = new Set(sameView ? presentation.deliveredPages : []);
  let firstUnreadPage = 0;
  while (delivered.has(firstUnreadPage)) firstUnreadPage += 1;
  let repeatedPages = 0;
  if (sameView) {
    repeatedPages = Math.max(0, (presentation.deliveries ?? delivered.size) - delivered.size);
  }

  return {
    uniquePages: delivered.size,
    repeatedPages,
    nextPage: firstUnreadPage < view.count ? firstUnreadPage : null,
  };
}

function diagnosticNextAction(superseded, phase) {
  if (superseded || phase === "reading-pages") {
    return "resume-review";
  }
  if (phase === "context-recovery") {
    return "recover-context";
  }
  if (phase === "awaiting-assessment") {
    return "evaluate";
  }

  return null;
}

// Observation only: never reconciles scope, records page delivery, or approves freshness.
export async function readSemanticDiagnostics({ cwd, requestPath }) {
  const target = await loadRequestForOperation({
    cwd,
    requestPath,
  });
  const state = await readRequiredCurrentState(target.cacheDirectory, target.checkId);
  const { stored, currentState, requestPath: currentPath } = await readStoredRequest(
    target.cacheDirectory,
    target.checkId,
    state.requestId,
    {
      requireCurrent: false,
      observedState: state,
    },
  );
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

  const nextAction = finalResult ? null : diagnosticNextAction(superseded, phase);
  return {
    checkId: target.checkId,
    requestedId: target.requestId,
    currentId: currentState.requestId,
    superseded,
    status: finalResult?.status ?? "PENDING",
    settlement: finalResult ? {
      completedAt: completedAt === undefined ? null : new Date(completedAt).toISOString(),
      scope: reviewedScope ? {
        mode: reviewedScope.mode,
        reviewScope: reviewedScope.reviewScope ?? null,
        headCommit: reviewedScope.headCommit ?? null,
        baseCommit: reviewedScope.baseCommit ?? null,
        comparisonCommit: reviewedScope.comparisonCommit ?? null,
      } : null,
    } : null,
    phase,
    nextAction,
    freshness: "not-checked",
    selection: {
      reason: diagnostics?.selectionReason ?? "unrecorded",
      changedPaths: stored.payload.scope.changedPaths.length,
      contextSelectors: stored.payload.scope.contextPaths.length
        + (stored.payload.scope.callerContextPaths?.length ?? 0)
        + (stored.payload.scope.externalContextPaths?.length ?? 0)
        + retainedPinnedSupport(stored.payload.scope).length,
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

function missingReviewPages(presentation) {
  if (!presentation) return [];

  if (!Number.isSafeInteger(presentation.count) || presentation.count < 1
    || !Array.isArray(presentation.deliveredPages)
    || presentation.deliveredPages.some(index => !Number.isSafeInteger(index) || index < 0 || index >= presentation.count)) {
    throw new Error("semantic review page presentation state is invalid");
  }

  const delivered = new Set(presentation.deliveredPages);
  const missing = [];
  for (let index = 0; index < presentation.count; index += 1) {
    if (!delivered.has(index)) missing.push(index);
  }
  return missing;
}

export async function completeSemanticEvaluation({ cwd, requestPath, assessment, waiver }) {
  let target;
  try {
    target = await loadRequestForOperation({ cwd, requestPath });
  } catch (error) {
    if (error instanceof InvalidSemanticRequestFilename) {
      throw error;
    }

    return requestBlock(undefined, error);
  }

  if (target.checkId === waiver?.id) {
    return waivedVerificationResult(waiver);
  }

  let assessmentLease;
  try {
    return await withCheckLock(target.cacheDirectory, target.checkId, async () => {
      const { result: reconciled, stored, currentState } = await reconcileRequest(target);
      if (reconciled) return reconciled;
      if (stored.payload.continuation && process.env.OMP_VERIFIER_FRESH_REVIEWER !== target.absoluteRequestPath) {
        assessmentLease = await tryClaimRequestLease(target.absoluteRequestPath);
        if (!assessmentLease) {
          return {
            id: target.checkId,
            status: "PENDING",
            summary: "A fresh reviewer owns this checkpoint; this assessment was not applied",
            nextCheck: "Wait for the existing handoff command to return before resuming this review.",
          };
        }
      }

      const batchIndex = assessment?.batchIndex;
      const presentation = batchIndex === undefined
        ? currentState.pagePresentation
        : currentState.batchPagePresentations?.[batchIndex];
      const missingPages = missingReviewPages(presentation);
      if (missingPages.length > 0) {
        return {
          ...requestEnvelope(stored.payload, target.absoluteRequestPath, currentState, batchIndex),
          reviewProgress: {
            nextPage: missingPages[0],
            missingPages,
          },
        };
      }

      if (!stored.payload.continuation && stored.payload.missingContext.length
        && (assessment?.status === "PASS" || assessment?.status === "FAIL")) {
        const { context, standard } = stored.payload;
        const recoverablePaths = new Set(context.changedCode
          .filter(record => record.rangeRecovery)
          .map(record => record.path));
        const nonCallerRequirements = standard.requiredContext.filter(required => required !== "callers");

        // Range recovery permits another capture attempt, not a source verdict.
        // Keep capacity failures and every other required-evidence guard intact.
        const otherMissingContext = semanticContextMissing(nonCallerRequirements, {
          context: {
            ...context,
            missingChangedPaths: context.missingChangedPaths.filter(path => !recoverablePaths.has(path)),
          },
        });

        if (otherMissingContext.length === 0) {
          return requestEnvelope(stored.payload, target.absoluteRequestPath);
        }
      }

      let result;
      try {
        result = normalizeSemanticAssessment(assessment, stored.payload, currentState);
      } catch (error) {
        const invalid = blocked(target.checkId, "Semantic assessment is invalid", error.message);
        return {
          ...invalid,
          evaluation: {
            mode: "agentic",
            requestId: stored.payload.requestId,
          },
          nextCheck: "Read the current request with review, recover any missing context, and correct the assessment using its requestId and exact captured source lines. Resubmit with evaluate; this rejected assessment has not consumed the request.",
        };
      }
      if (batchIndex !== undefined) {
        const checkpoint = { ...result, crossBatchNotes: assessment.crossBatchNotes };
        const nextState = {
          ...currentState,
          batchAssessments: { ...currentState.batchAssessments, [batchIndex]: checkpoint },
        };
        // The aggregate ledger changed. Its old receipts cannot acknowledge the new one.
        retireReviewPacket(nextState, currentState.pagePresentation);
        delete nextState.pagePresentation;
        const pending = requestEnvelope(stored.payload, target.absoluteRequestPath, nextState);
        await writeCurrentState(target.cacheDirectory, target.checkId, nextState);
        return pending;
      }
      const finalResult = finalAssessmentResult(stored.payload, result, currentState);
      const finalResultHash = priorAssessmentResultHash(stored, currentState.requestHash, finalResult);
      await writeCurrentState(target.cacheDirectory, target.checkId, {
        ...currentState,
        consumed: true,
        finalResult,
        ...(finalResultHash ? { finalResultHash } : {}),
      });
      return finalResult;
    });
  } catch (error) {
    return requestBlock(target.checkId, error);
  } finally {
    await assessmentLease?.close();
  }
}
