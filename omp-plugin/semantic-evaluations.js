import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import { addConfigurationEvidence } from "#root/omp-plugin/automatic-configuration-evidence.js";
import { previousSourceContext, validateFreshness } from "#root/omp-plugin/semantic-request-freshness.js";
import { automaticEvidenceScope } from "#root/omp-plugin/finding-scope.js";
import {
  captureRequest,
  matchesRetainedVerdict,
  persistCapturedReview,
  reconcileRequest,
  requestEnvelope,
  samePinnedDelivery,
} from "#root/omp-plugin/semantic-request-lifecycle.js";
import { finalAssessmentResult, normalizeSemanticAssessment } from "#root/omp-plugin/semantic-assessment.js";
import { validateContextPathLimit, validateSourceByteLimit } from "#root/omp-plugin/semantic-context.js";
import { semanticContextMissing } from "#root/omp-plugin/semantic-context-missing.js";
import { MAX_INVENTORY_FILE_BYTES } from "#root/omp-plugin/semantic-project-source.js";
import { fileSupportHeadCommit } from "#root/omp-plugin/semantic-delivery-hunks.js";
import { findPinnedSupport } from "#root/omp-plugin/semantic-support-search.js";
import { requestedPinnedSupport, retainedPinnedSupport } from "#root/omp-plugin/semantic-pinned-support.js";
import {
  requireAdmittedPinnedSupport,
  requireNewExternalEvidence,
} from "#root/omp-plugin/semantic-support-admission.js";
import { requestRenewalReason } from "#root/omp-plugin/semantic-continuation.js";
import { continuationBatch } from "#root/omp-plugin/semantic-continuation-review.js";
import {
  diagnosticNextAction,
  preparationReason,
  retireReviewPacket,
  reviewLineage,
  reviewTiming,
  unmatchedReviewDiagnostics,
} from "#root/omp-plugin/semantic-review-diagnostics.js";
import { buildSemanticReviewPage, paginateSemanticReview } from "#root/omp-plugin/semantic-review-pages.js";
import { projectRenewedReview, retainedReviewEvidence } from "#root/omp-plugin/semantic-review-delta.js";
import { matchPriorAssessment, priorAssessmentResultHash } from "#root/omp-plugin/semantic-prior-assessment.js";
import { hasActiveRequestLease, tryClaimRequestLease } from "#root/omp-plugin/file-lease.js";
import { currentVerificationRestart } from "#root/omp-plugin/verification-restart.js";
import { blocked, requestBlock, reviewRequestBlock } from "#root/omp-plugin/semantic-request-errors.js";
import {
  GENERATION,
  InvalidSemanticRequestFilename,
  loadRequestForOperation,
  previousRequest,
  readCurrentState,
  readRequiredCurrentState,
  readStoredRequest,
  requestCacheRoot,
  storedRequestPath,
  withCheckLock,
  writeCurrentState,
} from "#root/omp-plugin/semantic-request-store.js";
import { repositoryFileStateKey } from "#root/bin/runtime/review-storage.mjs";

export { InvalidSemanticRequestFilename };

const MAX_OWNED_RENEWALS = 4;

// Edit feedback is advisory and must never replace a saved manual or delivery request.
export async function captureEditReview(check, repositoryRoot, changedPaths, baseline) {
  const { payload: captured, stored } = await captureRequest({
    check,
    repositoryRoot,
    changedPaths,
    contextPaths: [],
    maxSourceBytes: MAX_INVENTORY_FILE_BYTES,
  });
  const guidance = addConfigurationEvidence(captured, baseline);
  // Freshness uses the full capture. Citations can only refer to evidence sent to the worker.
  const context = editEvidence(captured.context, captured.standard.requiredContext);
  const payload = { ...captured, context };
  const verifyFreshness = () => validateFreshness({ checkId: check.id, repositoryRoot, stored });
  return {
    payload,
    guidance,
    sourceInventory: captured.context.sourceInventory,
    verifyFreshness,
    async assess(assessment, context = payload.context) {
      await verifyFreshness();
      const reviewed = { ...payload, context };
      const normalized = normalizeSemanticAssessment(assessment, reviewed, {});
      return finalAssessmentResult(reviewed, normalized, {});
    },
  };
}

function editEvidence(context, requiredContext) {
  const evidence = {
    changedPaths: context.changedPaths,
    changedCode: context.changedCode,
    projectGuidance: context.projectGuidance,
    guidanceRequirements: context.guidanceRequirements,
    editComparison: context.editComparison,
    callerContextPaths: context.callerContextPaths,
    notes: context.notes,
  };
  // The same record can satisfy both requirements, regardless of its retrieval group.
  if (requiredContext.includes("callers") || requiredContext.includes("siblings")) {
    evidence.callers = context.callers;
    evidence.siblings = context.siblings;
    evidence.siblingInventory = context.siblingInventory;
    evidence.evidenceTruncated = context.evidenceTruncated;
  }
  return evidence;
}

// Called under the check lock. Exact assessments observe replacements but never follow them.
export function readExactSemanticAssessment(target) {
  return reconcileRequest(target, { exact: true, showHistorical: true });
}

// A running reviewer may follow only successors persisted with its original lease.
export async function readOwnedSemanticAssessment(target, ownerHash) {
  const state = await readRequiredCurrentState(target.cacheDirectory, target.stateKey);
  const assessment = state.oneShotAssessment;
  if (assessment?.ownerHash !== ownerHash || assessment.leaseRequestId !== target.requestId) {
    return readExactSemanticAssessment(target);
  }

  return readExactSemanticAssessment({
    ...target,
    requestId: state.requestId,
    absoluteRequestPath: storedRequestPath(target.cacheDirectory, target.stateKey, state.requestId),
  });
}

function assessmentLeasePath(target, state) {
  return storedRequestPath(
    target.cacheDirectory,
    target.stateKey,
    state.oneShotAssessment?.leaseRequestId ?? state.requestId,
  );
}

export async function isOwnedReviewSuccessor({ cwd, requestPath, initialPath }) {
  const target = await loadRequestForOperation({ cwd, requestPath });
  return withCheckLock(target.cacheDirectory, target.stateKey, async () => {
    const state = await readRequiredCurrentState(target.cacheDirectory, target.stateKey);
    const owner = await exactReviewOwner(target, state);
    return Boolean(owner?.leaseRequestId && assessmentLeasePath(target, state) === initialPath);
  });
}

async function exactReviewOwner(target, state) {
  const owner = process.env.OMP_VERIFIER_ASSESSMENT_OWNER;
  const assessment = state.oneShotAssessment;
  if (!owner || state.requestId !== target.requestId || assessment?.ownerHash !== oneShotOwnerHash(owner)) return;

  if (await hasActiveRequestLease(assessmentLeasePath(target, state), assessment)) return assessment;
}

function ownedReviewView(result, assessment) {
  return paginateSemanticReview(projectRenewedReview(result, assessment.retainedEvidence));
}

function fullyDeliveredToOwner(state, assessment) {
  const receipt = state.pagePresentation;
  return receipt?.ownerHash === assessment.ownerHash && missingReviewPages(receipt).length === 0;
}

function renewOwnedAssessment(assessment, state, previousPayload, nextPayload) {
  const renewals = (assessment.renewals ?? 0) + 1;
  if (renewals > MAX_OWNED_RENEWALS) throw new Error("One-shot supporting evidence renewal limit reached");
  const retainedEvidence =
    !previousPayload.priorAssessment && !nextPayload.priorAssessment && fullyDeliveredToOwner(state, assessment)
      ? retainedReviewEvidence(previousPayload, nextPayload)
      : undefined;
  return { ...assessment, renewals, retainedEvidence };
}

async function reusableResult({
  cacheDirectory,
  stateKey,
  check,
  repositoryRoot,
  changedPaths,
  contextPaths,
  maxSourceBytes,
  sourceRecovery,
  automaticScope,
  supportHeadCommit,
  restartId,
  reuseExisting,
  retryBlocked,
}) {
  try {
    const state = await readCurrentState(cacheDirectory, stateKey);
    if (!state?.requestId) return undefined;
    if (!reuseExisting && state.requestId !== restartId) {
      return undefined;
    }

    const result = state.finalResult;
    if (state.consumed && !matchesRetainedVerdict(result, check.id, state.requestId)) return undefined;
    if (retryBlocked && state.consumed && result.status === "BLOCKED") return undefined;

    const { stored, requestPath } = await readStoredRequest(cacheDirectory, check.id, state.requestId, {
      requireCurrent: false,
      observedState: state,
      stateKey,
    });
    const { payload, runtime } = stored;

    const selectedPaths = [...new Set(changedPaths)].sort();
    if (
      payload.scope.repositoryRoot !== repositoryRoot ||
      !isDeepStrictEqual(payload.generation, GENERATION) ||
      runtime.manifestPath !== check.manifestPath ||
      runtime.packagePath !== check.packagePath ||
      !isDeepStrictEqual(payload.scope.changedPaths, selectedPaths) ||
      !contextPaths.every((selector) => payload.scope.contextPaths.includes(selector)) ||
      payload.scope.maxSourceBytes !== maxSourceBytes ||
      payload.scope.supportHeadCommit !== supportHeadCommit ||
      !isDeepStrictEqual(payload.scope.sourceRecovery, sourceRecovery) ||
      !isDeepStrictEqual(payload.scope.automatic?.viewedPaths, automaticScope?.viewedPaths) ||
      !isDeepStrictEqual(payload.scope.automatic?.priorEvidenceTarget, automaticScope?.priorEvidenceTarget) ||
      !isDeepStrictEqual(payload.scope.automatic?.tipReviewTarget, automaticScope?.tipReviewTarget) ||
      !isDeepStrictEqual(
        automaticEvidenceScope(payload.scope.automatic, selectedPaths),
        automaticEvidenceScope(automaticScope, selectedPaths),
      )
    ) {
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
        nextPage: nextPage ?? view.count - 1,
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
  selectedFile = false,
  repositoryFile = false,
  selectionReason,
}) {
  if (!check || check.mode !== "agentic" || !check.manifestPath || !check.packagePath) {
    return blocked(check?.id || "semantic-evaluation", "Semantic verification check is not supported by this runtime");
  }

  try {
    if (repositoryFile && (changedPaths.length !== 1 || automaticScope)) {
      throw new Error("a repository-file review requires exactly one file and no automatic delivery scope");
    }

    let stateKey = check.id;
    if (repositoryFile) stateKey = repositoryFileStateKey(check.id, changedPaths[0]);

    const sourceByteLimit = validateSourceByteLimit(maxSourceBytes);
    const root = await realpath(repositoryRoot);
    const supportHeadCommit = selectedFile ? await fileSupportHeadCommit(root) : undefined;
    const cacheDirectory = await requestCacheRoot(root);
    return await withCheckLock(cacheDirectory, stateKey, async () => {
      const reuseExisting = allowReuse && !fresh;
      const restart = currentVerificationRestart();
      const key = `semantic:${stateKey}`;
      let restartId;
      if (!repositoryFile || !fresh) restartId = await restart?.read(key);
      if (reuseExisting || typeof restartId === "string") {
        const accepted = await reusableResult({
          cacheDirectory,
          stateKey,
          check,
          repositoryRoot: root,
          changedPaths,
          contextPaths,
          maxSourceBytes: sourceByteLimit,
          sourceRecovery,
          automaticScope,
          supportHeadCommit,
          restartId,
          reuseExisting,
          retryBlocked: repositoryFile,
        });
        if (accepted) {
          if (accepted.reviewRequest) {
            await restart?.save(key, accepted.reviewRequest.requestId);
          }
          return accepted;
        }
      }
      const previousCapture = await previousRequest(cacheDirectory, check.id, stateKey);
      const previous = previousCapture?.stored;
      const previousState = previousCapture?.currentState;
      const previousDelivery = previous?.payload.scope.automatic?.delivery;
      const delivery = automaticScope?.delivery;
      const isSameReview =
        previous?.payload.scope.repositoryRoot === root &&
        previous.payload.scope.supportHeadCommit === supportHeadCommit &&
        previous.runtime.manifestPath === check.manifestPath &&
        previous.runtime.packagePath === check.packagePath &&
        Boolean(previousDelivery) === Boolean(delivery) &&
        previousDelivery?.baseRef === delivery?.baseRef &&
        isDeepStrictEqual(previous.payload.scope.automatic?.tipReviewTarget, automaticScope?.tipReviewTarget) &&
        previousDelivery?.reviewScope === delivery?.reviewScope;
      const isSameEvidenceScope =
        isSameReview &&
        previousDelivery?.mergeBaseCommit === delivery?.mergeBaseCommit &&
        previousDelivery?.comparisonCommit === delivery?.comparisonCommit &&
        isDeepStrictEqual(previous.payload.scope.changedPaths, [...new Set(changedPaths)].sort());
      // Repeat automatic committed reviews retain requested support across
      // revisions, but must revalidate its membership and recapture its hunks.
      const hasRetainedSupportingHunks =
        isSameReview &&
        delivery?.reviewScope !== undefined &&
        previous.payload.context.targetedContext?.some(
          (record) => record.source === "supporting-hunk" && !record.selector,
        );
      const retainSelectors =
        reuseExisting &&
        (isSameEvidenceScope || hasRetainedSupportingHunks) &&
        (!automaticScope || previous.payload.context.sourceInventory.scope === "delivery");
      const retainedScope = retainSelectors ? previous.payload.scope : undefined;
      const retainPinnedSupport =
        isSameEvidenceScope && (supportHeadCommit || samePinnedDelivery(previousDelivery, delivery));
      const result = await captureRequest({
        check,
        repositoryRoot: root,
        changedPaths,
        contextPaths: [...new Set([...(retainedScope?.contextPaths ?? []), ...contextPaths])],
        callerContextPaths: retainedScope?.callerContextPaths,
        externalContextPaths:
          delivery?.reviewScope !== undefined && !retainPinnedSupport ? undefined : retainedScope?.externalContextPaths,
        pinnedSupportSelectors: retainPinnedSupport ? retainedPinnedSupport(retainedScope) : undefined,
        supportHeadCommit,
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
      if (
        fresh &&
        delivery?.reviewScope === "commit" &&
        isSameEvidenceScope &&
        previousState.consumed &&
        isDeepStrictEqual(previous.payload.scope.automatic, result.payload.scope.automatic) &&
        matchesRetainedVerdict(previousState.finalResult, check.id, previousState.requestId)
      ) {
        previousResult = previousState.finalResult;
      }

      const requestPath = await persistCapturedReview({
        cacheDirectory,
        stateKey,
        stored: result.stored,
        previous: previousCapture,
        previousResult,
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
  confirmExternalTarget,
  surroundingPaths = [],
  supportingRanges = [],
  findSupport,
  removeContextPaths = [],
  continuation = false,
  batchIndex,
  maxContextPaths,
  resume = false,
  textPageIndex,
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

  try {
    return await withCheckLock(target.cacheDirectory, target.stateKey, async () => {
      if (typeof resume !== "boolean") {
        throw new Error("resume must be a boolean");
      }
      const requestedSupport = requestedPinnedSupport(surroundingPaths, supportingRanges);
      const hasContextOptions = [
        contextPaths,
        callerContextPaths,
        externalContextPaths,
        requestedSupport,
        removeContextPaths,
      ].some((paths) => !Array.isArray(paths) || paths.length > 0);
      let explicitSupport;
      if (findSupport !== undefined) {
        explicitSupport = "--find-support";
      } else if (surroundingPaths.length) {
        explicitSupport = "surrounding lines";
      } else if (supportingRanges.length) {
        explicitSupport = "--supporting-range";
      }
      const hasReviewOptions =
        continuation || batchIndex !== undefined || maxContextPaths !== undefined || hasContextOptions;
      if (resume && hasReviewOptions) {
        throw new Error("resume cannot be combined with continuation renewal, batch selection, or context options");
      }

      const {
        result: reconciled,
        stored,
        currentState,
        finalResult,
      } = await reconcileRequest(target, {
        explicitSupport,
        externalRequested: externalContextPaths.length > 0,
        showHistorical: !resume && !hasReviewOptions && findSupport === undefined,
        exact:
          Boolean(confirmExternalTarget) ||
          findSupport !== undefined ||
          Boolean(process.env.OMP_VERIFIER_ASSESSMENT_OWNER),
      });
      if (reconciled) {
        if (confirmExternalTarget && ["PASS", "FAIL"].includes(reconciled.status)) {
          return blocked(target.checkId, "Cannot add dependency evidence to a completed verdict");
        }
        if (resume && reconciled.reviewRequest) {
          return {
            ...reconciled,
            reviewPage: buildSemanticReviewPage(reconciled),
          };
        }

        return reconciled;
      }
      if (confirmExternalTarget) {
        if (!stored.payload.scope.automatic?.delivery?.reviewScope) {
          throw new Error("Assessment with --external-context requires a commit or final review");
        }
        if (await hasActiveRequestLease(assessmentLeasePath(target, currentState), currentState.oneShotAssessment)) {
          return assessmentBusy(target.checkId);
        }
        await confirmExternalTarget({ repositoryRoot: target.repositoryRoot, stored, currentState });
      }
      const owner = await exactReviewOwner(target, currentState);
      if (process.env.OMP_VERIFIER_ONE_SHOT_REQUEST && (contextPaths.length || findSupport !== undefined)) {
        if (!owner) throw new Error("Only the active reviewer may request supporting evidence");
        if (contextPaths.length && !stored.payload.scope.automatic?.delivery?.reviewScope) {
          throw new Error("Use --supporting-range for pinned file evidence, not --context");
        }
      }
      if (findSupport !== undefined) {
        if (hasReviewOptions || resume || textPageIndex > 0) throw new Error("Use --find-support alone");
        try {
          return await findPinnedSupport(stored.payload, findSupport);
        } catch (error) {
          return {
            ...blocked(target.checkId, `Supporting lookup failed: ${JSON.stringify(findSupport)}`, error.message),
            nextCheck:
              "Narrow the literal or request an exact --supporting-range on the same request. If required evidence remains unavailable, report BLOCKED.",
          };
        }
      }
      if (resume) {
        const result = requestEnvelope(stored.payload, target.absoluteRequestPath, currentState);
        const view = owner ? ownedReviewView(result, owner) : paginateSemanticReview(result);
        const receiptState = currentState.pagePresentation?.ownerHash === owner?.ownerHash ? currentState : {};
        const { nextPage } = reviewPageProgress(view, receiptState);
        const pageIndex = nextPage ?? view.count - 1;
        return {
          ...result,
          reviewPage: view.page(pageIndex),
        };
      }

      if (!Array.isArray(contextPaths)) throw new Error("contextPaths must be an array of project-relative paths");
      if (!Array.isArray(callerContextPaths))
        throw new Error("callerContextPaths must be an array of project-relative paths");
      if (!Array.isArray(externalContextPaths))
        throw new Error("externalContextPaths must be an array of pinned external selectors");
      if (!Array.isArray(removeContextPaths))
        throw new Error("removeContextPaths must be an array of retained selectors");
      if (
        finalResult &&
        (contextPaths.length ||
          callerContextPaths.length ||
          (externalContextPaths.length && stored.payload.scope.automatic?.delivery?.reviewScope === undefined) ||
          removeContextPaths.length ||
          maxContextPaths !== undefined ||
          batchIndex !== undefined)
      ) {
        throw new Error(
          "renewing a completed BLOCKED request must preserve its context, budgets, and complete review scope",
        );
      }

      const previousContextPaths = stored.payload.scope.contextPaths;
      const previousCallerContext = stored.payload.scope.callerContextPaths ?? [];
      const previousExternalContext = stored.payload.scope.externalContextPaths ?? [];
      const previousPinnedSupport = retainedPinnedSupport(stored.payload.scope);
      const retainedSelectors = new Set([
        ...previousContextPaths,
        ...previousCallerContext,
        ...previousExternalContext,
        ...previousPinnedSupport.map(({ selector }) => selector),
      ]);
      const removedSelectors = new Set(removeContextPaths);
      for (const selector of removedSelectors) {
        if (!retainedSelectors.has(selector)) throw new Error(`context selector is not retained: ${selector}`);
      }
      const additionalContextPaths = [
        ...new Set([...previousContextPaths.filter((selector) => !removedSelectors.has(selector)), ...contextPaths]),
      ];
      const additionalCallerContext = [
        ...new Set([
          ...previousCallerContext.filter((selector) => !removedSelectors.has(selector)),
          ...callerContextPaths,
        ]),
      ];
      const additionalExternalContext = [
        ...new Set([
          ...previousExternalContext.filter((selector) => !removedSelectors.has(selector)),
          ...externalContextPaths,
        ]),
      ];
      const additionalPinnedSupport = previousPinnedSupport.filter(({ selector }) => !removedSelectors.has(selector));
      const newPinnedSelectors = [];
      for (const selection of requestedSupport) {
        if (
          additionalPinnedSupport.some(
            ({ kind, selector }) => selection.kind === kind && selection.selector === selector,
          )
        ) {
          continue;
        }
        additionalPinnedSupport.push(selection);
        if (
          !previousPinnedSupport.some(
            ({ kind, selector }) => selection.kind === kind && selection.selector === selector,
          )
        ) {
          newPinnedSelectors.push(selection);
        }
      }
      const requestedContextPathLimit =
        maxContextPaths === undefined ? stored.payload.scope.maxContextPaths : maxContextPaths;
      const contextPathLimit = validateContextPathLimit(requestedContextPathLimit);
      const hasLimitChange = maxContextPaths !== undefined && maxContextPaths !== stored.payload.scope.maxContextPaths;
      const hasContextChanges =
        removedSelectors.size > 0 ||
        additionalContextPaths.length !== previousContextPaths.length ||
        additionalCallerContext.length !== previousCallerContext.length ||
        additionalExternalContext.length !== previousExternalContext.length ||
        newPinnedSelectors.length > 0;
      if (typeof continuation !== "boolean") throw new Error("continuation must be a boolean");
      if (batchIndex !== undefined && (continuation || hasContextChanges || hasLimitChange)) {
        throw new Error(
          "batch selection cannot be combined with continuation renewal, context changes, or selector-limit changes",
        );
      }
      const newExternalSelectors = externalContextPaths.filter(
        (selector) => !previousExternalContext.includes(selector),
      );
      if (finalResult && !newPinnedSelectors.length && !newExternalSelectors.length) {
        return finalResult;
      }
      if (!hasContextChanges && !continuation && !hasLimitChange) {
        const result = requestEnvelope(stored.payload, target.absoluteRequestPath, currentState, batchIndex);
        if (owner?.retainedEvidence && textPageIndex !== undefined) {
          result.reviewPage = ownedReviewView(result, owner).page(textPageIndex);
        }

        return result;
      }
      if (process.env.OMP_VERIFIER_ASSESSMENT_OWNER && !owner) {
        throw new Error("The one-shot reviewer does not own this evidence renewal");
      }
      if (owner && (continuation || stored.payload.continuation || hasLimitChange)) {
        throw new Error(
          "A running one-shot review can renew supporting evidence only; its scope and limits must stay fixed",
        );
      }
      if (owner?.settlement) throw new Error("An assessed one-shot request cannot renew evidence");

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
          supportHeadCommit: stored.payload.scope.supportHeadCommit,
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
      if ((finalResult || confirmExternalTarget) && newExternalSelectors.length) {
        requireNewExternalEvidence(stored.payload, result.payload, newExternalSelectors);
      }
      const oneShotAssessment = owner && renewOwnedAssessment(owner, currentState, stored.payload, result.payload);
      const nextRequestPath = await persistCapturedReview({
        ...target,
        stored: result.stored,
        previous: { stored, currentState, requestPath: target.absoluteRequestPath },
        previousResult: finalResult,
        oneShotAssessment,
      });
      const pending = requestEnvelope(result.payload, nextRequestPath);
      if (oneShotAssessment?.retainedEvidence && textPageIndex !== undefined) {
        pending.reviewPage = ownedReviewView(pending, oneShotAssessment).page(0);
      }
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
  if (
    !page ||
    !Number.isSafeInteger(page.index) ||
    !Number.isSafeInteger(page.count) ||
    page.index < 0 ||
    page.count < 1 ||
    page.index >= page.count ||
    !/^[a-f0-9]{64}$/.test(page.viewFingerprint)
  ) {
    throw new Error("semantic review page identity is invalid");
  }

  const target = await loadRequestForOperation({ cwd, requestPath: page.path });
  if (page.requestId !== target.requestId) {
    throw new Error("semantic review page requestId does not match its request path");
  }

  await withCheckLock(target.cacheDirectory, target.stateKey, async () => {
    const { currentState, stored } = await readStoredRequest(target.cacheDirectory, target.checkId, target.requestId, {
      stateKey: target.stateKey,
    });
    const owner = await exactReviewOwner(target, currentState);
    if (
      !owner &&
      (await hasActiveRequestLease(assessmentLeasePath(target, currentState), currentState.oneShotAssessment))
    ) {
      return;
    }

    const isBatch = page.batchIndex !== undefined;
    if (isBatch) continuationBatch(stored.payload, page.batchIndex);
    const previous = isBatch ? currentState.batchPagePresentations?.[page.batchIndex] : currentState.pagePresentation;
    const ownerHash = owner?.ownerHash;
    const sameView =
      previous?.viewFingerprint === page.viewFingerprint &&
      previous.count === page.count &&
      previous.ownerHash === ownerHash;
    const deliveredPages = sameView ? previous.deliveredPages : [];

    const delivered = new Set(deliveredPages);
    delivered.add(page.index);
    const presentation = {
      viewFingerprint: page.viewFingerprint,
      count: page.count,
      deliveredPages: [...delivered].sort((left, right) => left - right),
      totalBytes: page.totalBytes,
      ...(ownerHash ? { ownerHash } : {}),
      deliveries: (sameView ? (previous.deliveries ?? deliveredPages.length) : 0) + 1,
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
    await writeCurrentState(target.cacheDirectory, target.stateKey, nextState);
  });
}

function reviewPageProgress(view, state) {
  const presentation =
    view.batchIndex === undefined ? state.pagePresentation : state.batchPagePresentations?.[view.batchIndex];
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

  const nextAction = finalResult ? null : diagnosticNextAction(superseded, phase);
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

function missingReviewPages(presentation) {
  if (!presentation) return [];

  if (
    !Number.isSafeInteger(presentation.count) ||
    presentation.count < 1 ||
    !Array.isArray(presentation.deliveredPages) ||
    presentation.deliveredPages.some(
      (index) => !Number.isSafeInteger(index) || index < 0 || index >= presentation.count,
    )
  ) {
    throw new Error("semantic review page presentation state is invalid");
  }

  const delivered = new Set(presentation.deliveredPages);
  const missing = [];
  for (let index = 0; index < presentation.count; index += 1) {
    if (!delivered.has(index)) missing.push(index);
  }
  return missing;
}

function oneShotOwnerHash(owner) {
  return createHash("sha256").update(owner).digest("hex");
}

export function oneShotAssessmentOwner(owner) {
  return { ownerHash: oneShotOwnerHash(owner), ownerPid: process.pid };
}

function assessmentBusy(checkId) {
  return {
    id: checkId,
    status: "PENDING",
    summary: "Another reviewer owns this request; this assessment was not applied",
    nextCheck: "Wait for the existing reviewer to finish before resuming this review.",
  };
}

export async function completeSemanticEvaluation({ cwd, requestPath, assessment }) {
  let target;
  try {
    target = await loadRequestForOperation({ cwd, requestPath });
  } catch (error) {
    if (error instanceof InvalidSemanticRequestFilename) {
      throw error;
    }

    return requestBlock(undefined, error);
  }

  let assessmentLease;
  try {
    return await withCheckLock(target.cacheDirectory, target.stateKey, async () => {
      const state = await readRequiredCurrentState(target.cacheDirectory, target.stateKey);
      const owner = await exactReviewOwner(target, state);
      if (process.env.OMP_VERIFIER_ASSESSMENT_OWNER && !owner) {
        throw new Error("the one-shot assessment owner does not hold this exact request");
      }
      if (!owner && !state.consumed) {
        if (await hasActiveRequestLease(assessmentLeasePath(target, state), state.oneShotAssessment)) {
          return assessmentBusy(target.checkId);
        }

        const currentPath = storedRequestPath(target.cacheDirectory, target.stateKey, state.requestId);
        assessmentLease = await tryClaimRequestLease(currentPath);
        if (!assessmentLease) return assessmentBusy(target.checkId);
      }
      const { result: reconciled, stored, currentState } = await reconcileRequest(target, { exact: Boolean(owner) });
      if (reconciled) return reconciled;

      const staged = owner && currentState.oneShotAssessment.settlement;
      if (staged) return staged.finalResult;

      const batchIndex = assessment?.batchIndex;
      const presentation =
        batchIndex === undefined ? currentState.pagePresentation : currentState.batchPagePresentations?.[batchIndex];
      if (currentState.requiresReviewDelivery && (!presentation || presentation.ownerHash !== owner?.ownerHash)) {
        const result = requestEnvelope(stored.payload, target.absoluteRequestPath, currentState, batchIndex);
        const reviewPage = owner ? ownedReviewView(result, owner).page(0) : buildSemanticReviewPage(result);
        return { ...result, reviewPage };
      }

      const missingPages = missingReviewPages(presentation);
      if (missingPages.length > 0) {
        const result = requestEnvelope(stored.payload, target.absoluteRequestPath, currentState, batchIndex);
        return {
          ...result,
          ...(owner?.retainedEvidence ? { reviewPage: ownedReviewView(result, owner).page(missingPages[0]) } : {}),
          reviewProgress: {
            nextPage: missingPages[0],
            missingPages,
          },
        };
      }

      if (
        !stored.payload.continuation &&
        stored.payload.missingContext.length &&
        (assessment?.status === "PASS" || assessment?.status === "FAIL")
      ) {
        const { context, standard } = stored.payload;
        const recoverablePaths = new Set(
          context.changedCode.filter((record) => record.rangeRecovery).map((record) => record.path),
        );
        const nonCallerRequirements = standard.requiredContext.filter((required) => required !== "callers");

        // Range recovery permits another capture attempt, not a source verdict.
        // Keep capacity failures and every other required-evidence guard intact.
        const otherMissingContext = semanticContextMissing(nonCallerRequirements, {
          context: {
            ...context,
            missingChangedPaths: context.missingChangedPaths.filter((path) => !recoverablePaths.has(path)),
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
          nextCheck:
            "Read the current request with review, recover any missing context, and correct the assessment using its requestId and exact captured source lines. Resubmit with evaluate; this rejected assessment has not consumed the request.",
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
        await writeCurrentState(target.cacheDirectory, target.stateKey, nextState);
        return pending;
      }
      const finalResult = finalAssessmentResult(stored.payload, result, currentState);
      const finalResultHash = priorAssessmentResultHash(stored, currentState.requestHash, finalResult);
      const settlement = { consumed: true, finalResult, ...(finalResultHash ? { finalResultHash } : {}) };
      // Only the coordinator accepts a one-shot result after rechecking the live target.
      const nextState = owner
        ? { ...currentState, oneShotAssessment: { ...currentState.oneShotAssessment, settlement } }
        : { ...currentState, ...settlement };
      await writeCurrentState(target.cacheDirectory, target.stateKey, nextState);
      return finalResult;
    });
  } catch (error) {
    return requestBlock(target.checkId, error);
  } finally {
    await assessmentLease?.close();
  }
}
