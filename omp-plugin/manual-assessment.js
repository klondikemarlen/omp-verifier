import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { tryClaimRequestLease } from "#root/omp-plugin/file-lease.js";
import { confirmFreshReviewerTarget } from "#root/omp-plugin/fresh-reviewer-target.js";
import { isOneShotModelSelector, runOneShotReviewer } from "#root/omp-plugin/one-shot-reviewer-process.js";
import { oneShotAssessmentOwner, readExactSemanticAssessment } from "#root/omp-plugin/semantic-evaluations.js";
import { blocked, requestBlock } from "#root/omp-plugin/semantic-request-errors.js";
import {
  InvalidSemanticRequestFilename,
  loadRequestForOperation,
  readCurrentState,
  withCheckLock,
  writeCurrentState,
} from "#root/omp-plugin/semantic-request-store.js";
import { waivedVerificationResult } from "#root/omp-plugin/waived-verification-result.js";

const execFileAsync = promisify(execFile);

export async function assessSemanticRequest({ cwd, requestPath, model, pullRequest, targetBranch, waiver, handoff }, dispatch = runOneShotReviewer) {
  let target;
  try {
    target = await loadRequestForOperation({ cwd, requestPath });
  } catch (error) {
    if (error instanceof InvalidSemanticRequestFilename) throw error;

    return requestBlock(undefined, error);
  }

  const { repositoryRoot, cacheDirectory, checkId, requestId, absoluteRequestPath } = target;
  if (checkId === waiver?.id) return waivedVerificationResult(waiver);

  const leaseOwner = randomUUID();
  const owner = oneShotAssessmentOwner(leaseOwner);
  let lease;
  let leaseRecorded = false;
  try {
    const claimed = await withCheckLock(cacheDirectory, checkId, async () => {
      const { stored, currentState, result } = await readExactSemanticAssessment(target);
      if (!stored) return { result };

      const confirmTarget = deliveryConfirmation({ repositoryRoot, stored, currentState, pullRequest, targetBranch });
      if (result) {
        await confirmTarget();
        return { result };
      }

      lease = await tryClaimRequestLease(absoluteRequestPath);
      if (!lease) {
        return { result: {
          id: checkId,
          status: "PENDING",
          summary: "Another reviewer already owns this exact request; no new reviewer was started",
          nextCheck: "Wait for the existing reviewer to finish before retrying this request.",
        } };
      }

      await writeCurrentState(cacheDirectory, checkId, { ...currentState, oneShotAssessment: { ...owner, leaseFd: lease.fd } });
      leaseRecorded = true;
      return { confirmTarget };
    });
    if (claimed.result) return claimed.result;

    let reviewerModel = model;
    if (model === "advisor") {
      try {
        reviewerModel = await configuredAdvisorModel(repositoryRoot);
      } catch (error) {
        return blocked(checkId, "Advisor model could not be selected", error.message);
      }
    }

    const coordinator = process.env.OMP_VERIFIER_COORDINATOR ?? fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));
    const reviewTarget = await claimed.confirmTarget();
    let dispatchError;
    try {
      await dispatch({ cwd: repositoryRoot, requestPath: absoluteRequestPath, coordinator, reviewTarget, model: reviewerModel, leaseOwner, handoff });
    } catch (error) {
      dispatchError = error;
    }

    return await withCheckLock(cacheDirectory, checkId, async () => {
      const { result, currentState } = await readExactSemanticAssessment(target);
      if (dispatchError) return blocked(checkId, "One-shot reviewer did not complete", dispatchError.message);
      if (result?.status === "SUPERSEDED") return result;
      const staged = currentState?.oneShotAssessment;
      if (staged?.ownerHash !== owner.ownerHash) throw new Error("one-shot assessment lost ownership of its request");
      if (!staged.settlement) {
        return {
          ...blocked(checkId, "One-shot reviewer exited without settling the request"),
          evaluation: { mode: "agentic", requestId },
          nextCheck: "Inspect diagnostics for the exact request and restore any missing review prerequisites before retrying.",
        };
      }

      const acceptedTarget = await claimed.confirmTarget();
      delete currentState.oneShotAssessment;
      await writeCurrentState(cacheDirectory, checkId, {
        ...currentState,
        ...staged.settlement,
        assessmentModelSource: model === "advisor" ? "modelRoles.advisor" : "explicit",
        ...(acceptedTarget ? { oneShotReviewTarget: acceptedTarget } : {}),
      });
      leaseRecorded = false;
      return staged.settlement.finalResult;
    });
  } catch (error) {
    return requestBlock(checkId, error);
  } finally {
    try {
      if (leaseRecorded) {
        await withCheckLock(cacheDirectory, checkId, async () => {
          const state = await readCurrentState(cacheDirectory, checkId);
          if (state?.requestId !== requestId || state.oneShotAssessment?.ownerHash !== owner.ownerHash) return;

          delete state.oneShotAssessment;
          await writeCurrentState(cacheDirectory, checkId, state);
        });
      }
    } finally {
      await lease?.close();
    }
  }
}

async function configuredAdvisorModel(cwd) {
  let settings;
  try {
    const { stdout } = await execFileAsync("omp", ["config", "get", "modelRoles", "--json"], {
      cwd,
      timeout: 10_000,
    });
    settings = JSON.parse(stdout);
  } catch {
    throw new Error("Could not read `omp config get modelRoles --json` in the owning checkout; retry the same request after restoring configuration access.");
  }

  const selector = settings?.value?.advisor;
  if (!isOneShotModelSelector(selector)) {
    throw new Error("Set modelRoles.advisor to an exact provider/model with optional effort, or pass an explicit --model for this request.");
  }
  return selector;
}

function deliveryConfirmation({ repositoryRoot, stored, currentState, pullRequest, targetBranch }) {
  const automatic = stored.payload.scope.automatic;
  const capturedTarget = currentState.oneShotReviewTarget ?? automatic?.tipReviewTarget ?? automatic?.priorEvidenceTarget;
  if (capturedTarget && ((pullRequest !== undefined && pullRequest !== capturedTarget.url)
    || (targetBranch !== undefined && targetBranch !== capturedTarget.targetBranch))) {
    throw new Error("PR/MR options do not match the request's captured delivery target");
  }

  return () => confirmFreshReviewerTarget({
    cwd: repositoryRoot,
    delivery: automatic?.delivery,
    pullRequest: pullRequest ?? capturedTarget?.url,
    targetBranch: targetBranch ?? capturedTarget?.targetBranch,
  });
}
