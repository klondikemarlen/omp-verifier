import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import configuredReviewerModel, { ReviewerModelLookupError } from "#root/omp-plugin/configured-reviewer-model.js";
import { automaticModelRole } from "#root/omp-plugin/verification-tier.js";
import { hasActiveRequestLease, tryClaimRequestLease } from "#root/omp-plugin/file-lease.js";
import { confirmFreshReviewerTarget } from "#root/omp-plugin/fresh-reviewer-target.js";
import { runOneShotReviewer } from "#root/omp-plugin/one-shot-reviewer-process.js";
import {
  oneShotAssessmentOwner,
  readExactSemanticAssessment,
  readOwnedSemanticAssessment,
  readSemanticEvaluation,
} from "#root/omp-plugin/semantic-evaluations.js";
import { blocked, requestBlock, semanticExecutionError } from "#root/omp-plugin/semantic-request-errors.js";
import { ReviewerTimeout } from "#root/omp-plugin/reviewer-process.js";
import {
  InvalidSemanticRequestFilename,
  loadRequestForOperation,
  readCurrentState,
  storedRequestPath,
  withCheckLock,
  writeCurrentState,
} from "#root/omp-plugin/semantic-request-store.js";
import { saveRuleAttempt } from "#root/omp-plugin/timing-history.js";

export async function assessSemanticRequest(
  { cwd, requestPath, model, pullRequest, targetBranch, handoff, onDispatch, retainedOnly, externalContextPaths },
  dispatch = runOneShotReviewer,
) {
  if (externalContextPaths?.length) {
    const review = await readSemanticEvaluation({
      cwd,
      requestPath,
      externalContextPaths,
      async confirmExternalTarget({ repositoryRoot, stored, currentState }) {
        const confirm = deliveryConfirmation({ repositoryRoot, stored, currentState, pullRequest, targetBranch });
        const live = await confirm();
        if (live) {
          pullRequest = live.url;
          targetBranch = live.targetBranch;
        }
      },
    });
    if (!review.reviewRequest) return review;
    requestPath = review.reviewRequest.path;
  }

  let target;
  try {
    target = await loadRequestForOperation({ cwd, requestPath });
  } catch (error) {
    if (error instanceof InvalidSemanticRequestFilename) throw error;

    return requestBlock(undefined, error);
  }

  const { repositoryRoot, cacheDirectory, checkId, stateKey, requestId, absoluteRequestPath } = target;

  const leaseOwner = randomUUID();
  const owner = oneShotAssessmentOwner(leaseOwner);
  let lease;
  let leaseRecorded = false;
  let attempt;
  try {
    const claimed = await withCheckLock(cacheDirectory, stateKey, async () => {
      const { stored, currentState, result, definition } = await readExactSemanticAssessment(target);
      if (!stored) return { result };

      const confirmTarget = deliveryConfirmation({ repositoryRoot, stored, currentState, pullRequest, targetBranch });
      if (result) {
        await confirmTarget();
        return { result };
      }

      if (retainedOnly) return { result: blocked(checkId, "The reviewed verdict is no longer available") };

      const previousAssessment = currentState.oneShotAssessment;
      const leaseRequestId = previousAssessment?.leaseRequestId ?? requestId;
      const hasPredecessorLease =
        leaseRequestId !== requestId &&
        (await hasActiveRequestLease(storedRequestPath(cacheDirectory, stateKey, leaseRequestId), previousAssessment));
      if (!hasPredecessorLease) lease = await tryClaimRequestLease(absoluteRequestPath);
      if (!lease) {
        return {
          result: {
            id: checkId,
            status: "PENDING",
            summary: "Another reviewer already owns this exact request; no new reviewer was started",
            nextCheck: "Wait for the existing reviewer to finish before retrying this request.",
          },
        };
      }

      await writeCurrentState(cacheDirectory, stateKey, {
        ...currentState,
        oneShotAssessment: { ...owner, leaseFd: lease.fd, leaseRequestId: requestId },
      });
      leaseRecorded = true;
      return { confirmTarget, definition };
    });
    if (claimed.result) return claimed.result;

    let reviewerModel = model;
    let modelSource = "explicit";
    if (model === "advisor" || model === "auto") {
      let role = "advisor";
      if (model === "auto") {
        role = automaticModelRole(claimed.definition).slice(1);
      }
      try {
        reviewerModel = await configuredReviewerModel(repositoryRoot, role);
        modelSource = `modelRoles.${role}`;
      } catch (error) {
        if (error instanceof ReviewerModelLookupError) {
          return semanticExecutionError(
            checkId,
            error.message,
            "Restore OMP configuration access or pass an explicit --model, then retry the same request.",
            requestId,
          );
        }
        return blocked(checkId, "Reviewer model could not be selected", error.message);
      }
    }

    const coordinator =
      process.env.OMP_VERIFIER_COORDINATOR ?? fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));
    const reviewTarget = await claimed.confirmTarget();
    attempt = { attemptId: randomUUID(), requestId, checkId, startedAt: Date.now(), status: "ERROR", usage: null };
    async function readProgress() {
      const state = await readCurrentState(cacheDirectory, stateKey);
      const assessment = state?.oneShotAssessment;
      if (assessment?.ownerHash !== owner.ownerHash) return;
      const receipt = state.pagePresentation;
      return {
        renewals: assessment.renewals ?? 0,
        delivered: receipt?.ownerHash === owner.ownerHash ? receipt.deliveredPages.length : 0,
        pages: receipt?.ownerHash === owner.ownerHash ? receipt.count : undefined,
        submitted: Boolean(assessment.settlement),
      };
    }
    const reviewers = new Set();
    const dispatchStart = performance.now();
    try {
      onDispatch?.(readProgress);
      await dispatch({
        cwd: repositoryRoot,
        requestPath: absoluteRequestPath,
        coordinator,
        reviewTarget,
        model: reviewerModel,
        readProgress,
        onReviewer: (selector) => reviewers.add(selector),
        leaseOwner,
        handoff,
        onUsage: (usage) => {
          attempt.usage = usage;
        },
      });
    } catch (error) {
      const state = await readCurrentState(cacheDirectory, stateKey).catch(() => undefined);
      const currentRequestId = state?.oneShotAssessment?.ownerHash === owner.ownerHash ? state.requestId : requestId;
      attempt.requestId = currentRequestId;
      return semanticExecutionError(
        checkId,
        error instanceof ReviewerTimeout ? "One-shot reviewer timed out" : "One-shot reviewer did not complete",
        "Check reviewer runtime and model availability, then retry the exact current request.",
        currentRequestId,
      );
    } finally {
      attempt.durationMs = Math.round(performance.now() - dispatchStart);
    }

    return await withCheckLock(cacheDirectory, stateKey, async () => {
      const { result, currentState, stored } = await readOwnedSemanticAssessment(target, owner.ownerHash);
      if (result?.status === "SUPERSEDED") {
        attempt.status = result.status;
        return result;
      }
      const staged = currentState?.oneShotAssessment;
      if (staged?.ownerHash !== owner.ownerHash) {
        return semanticExecutionError(
          checkId,
          "One-shot assessment lost ownership of its request",
          "Review the current request before retrying.",
          requestId,
        );
      }
      attempt.requestId = currentState.requestId;
      if (!staged.settlement) {
        return semanticExecutionError(
          checkId,
          "One-shot reviewer exited without settling the request",
          "Inspect diagnostics for the exact request and retry the assessment.",
          currentState.requestId,
        );
      }

      const confirmTarget = deliveryConfirmation({ repositoryRoot, stored, currentState, pullRequest, targetBranch });
      const acceptedTarget = await confirmTarget();
      delete currentState.oneShotAssessment;
      await writeCurrentState(cacheDirectory, stateKey, {
        ...currentState,
        ...staged.settlement,
        assessmentModelSource: modelSource,
        assessmentReviewers: [...reviewers],
        ...(acceptedTarget ? { oneShotReviewTarget: acceptedTarget } : {}),
      });
      leaseRecorded = false;
      attempt.status = staged.settlement.finalResult.status;
      return staged.settlement.finalResult;
    });
  } catch (error) {
    return requestBlock(checkId, error);
  } finally {
    try {
      if (leaseRecorded) {
        await withCheckLock(cacheDirectory, stateKey, async () => {
          const state = await readCurrentState(cacheDirectory, stateKey);
          const assessment = state?.oneShotAssessment;
          if (assessment?.leaseRequestId !== requestId || assessment.ownerHash !== owner.ownerHash) return;

          delete state.oneShotAssessment;
          await writeCurrentState(cacheDirectory, stateKey, state);
        });
      }
    } finally {
      await lease?.close();
      if (attempt) {
        // Observability is best-effort and never owns the lease or verdict.
        await saveRuleAttempt(repositoryRoot, attempt).catch(() => {});
      }
    }
  }
}

function deliveryConfirmation({ repositoryRoot, stored, currentState, pullRequest, targetBranch }) {
  const automatic = stored.payload.scope.automatic;
  const capturedTarget =
    currentState.oneShotReviewTarget ?? automatic?.tipReviewTarget ?? automatic?.priorEvidenceTarget;
  const delivery = automatic?.delivery;
  // A standalone run uses committed hunks but has no live PR. Exact reconciliation checks HEAD.
  const localCommit =
    stored.diagnostics?.selectionReason === "manual-automatic" &&
    delivery?.reviewScope === "commit" &&
    delivery.baseRef === "HEAD" &&
    delivery.baseCommit === delivery.headCommit &&
    !capturedTarget;
  if (
    capturedTarget &&
    ((pullRequest !== undefined && pullRequest !== capturedTarget.url) ||
      (targetBranch !== undefined && targetBranch !== capturedTarget.targetBranch))
  ) {
    throw new Error("PR/MR options do not match the request's captured delivery target");
  }

  return () =>
    confirmFreshReviewerTarget({
      cwd: repositoryRoot,
      delivery: localCommit ? undefined : delivery,
      pullRequest: pullRequest ?? capturedTarget?.url,
      targetBranch: targetBranch ?? capturedTarget?.targetBranch,
    });
}
