import { isDeepStrictEqual } from "node:util";

import { collectionPlan } from "#root/omp-plugin/collection-plan.js";
import { assessSemanticRequest } from "#root/omp-plugin/manual-assessment.js";
import { verificationCancellationSignal } from "#root/omp-plugin/run-timings.js";
import { confirmRepositoryReview, repositoryReviewIdentity } from "#root/omp-plugin/semantic-request-lifecycle.js";
import { obsoleteVerificationResult, revalidateVerificationResult } from "#root/omp-plugin/verification-freshness.js";
import { runCollectionUnit, selectedInputFailure } from "#root/omp-plugin/verifications.js";

async function checkUnit(unit, cwd, options) {
  try {
    const result = await runCollectionUnit(unit, cwd, options);
    if (!result.reviewRequest) return result;

    if (!options.model) return result;

    verificationCancellationSignal()?.throwIfAborted();
    const assessed = await assessSemanticRequest({
      cwd,
      requestPath: result.reviewRequest.path,
      model: options.model,
      handoff: options.handoff,
      onDispatch: () => verificationCancellationSignal()?.throwIfAborted(),
    });
    return { ...assessed, scope: result.scope };
  } catch (error) {
    verificationCancellationSignal()?.throwIfAborted();
    return selectedInputFailure(unit.check.id, "Could not verify selected inputs", error);
  }
}

async function confirmExecutables(results) {
  for (const [index, result] of results.entries()) {
    if (!result.freshness) continue;
    verificationCancellationSignal()?.throwIfAborted();
    const current = await revalidateVerificationResult(result);
    if (current !== result) results[index] = { ...current, scope: result.scope, collection: result.collection };
  }
}

async function confirmReviews(results, cwd, identities) {
  for (const [index, identity] of identities) {
    verificationCancellationSignal()?.throwIfAborted();
    const replacement = await confirmRepositoryReview(cwd, identity);
    if (replacement) results[index] = { ...replacement, collection: results[index].collection };
  }
}

function unexecutedScope({ target, tracked }, result) {
  const paths = result.scope?.changedPaths ?? result.matches?.map((match) => match.path) ?? [];
  return { target, tracked, unit: "unsupported", paths };
}

async function finalizeInventory(plan, selection, results) {
  let current;
  try {
    current = await collectionPlan(selection);
    if (!current) throw new Error(`Selected directory is no longer available: ${plan.target}`);
  } catch (error) {
    verificationCancellationSignal()?.throwIfAborted();
    results.push({
      id: "verifier:target",
      status: "BLOCKED",
      summary: "Could not recheck the collection target and rule selection",
      evidence: error.message,
      nextCheck: "Restore access to the checkout and rerun the same command.",
      collection: { target: plan.target, tracked: plan.tracked, unit: "unsupported", paths: [] },
    });
  }
  if (isDeepStrictEqual(plan, current)) return true;

  for (const blocker of current?.results ?? []) {
    if (blocker.status !== "BLOCKED" && blocker.status !== "ERROR") continue;
    if (plan.results.some((previous) => isDeepStrictEqual(previous, blocker))) continue;
    results.push({
      ...blocker,
      nextCheck: blocker.nextCheck ?? "Restore the selected inputs and rerun the same command.",
      collection: unexecutedScope(current, blocker),
    });
  }
  return false;
}

function withdrawResults(results) {
  return results.map((result) => {
    if (result.status === "BLOCKED" || result.status === "ERROR") return result;
    return { ...obsoleteVerificationResult(result.id), collection: result.collection };
  });
}

export async function runCollection(plan, selection, options, progress) {
  const { repositoryRoot, units, tracked, target } = plan;
  const results = plan.results.map((result) => ({
    ...result,
    collection: unexecutedScope(plan, result),
  }));
  const reviews = units.filter(({ check }) => check.mode === "agentic").length;
  const identities = [];
  progress?.start({ target, tracked, units: units.length, reviews, model: options.model });
  try {
    for (const [index, unit] of units.entries()) {
      verificationCancellationSignal()?.throwIfAborted();
      const { paths, check } = unit;
      progress?.step({
        label: check.label,
        path: paths.length === 1 ? paths[0] : undefined,
        index: index + 1,
        total: units.length,
      });
      const result = await checkUnit(unit, repositoryRoot, options);
      if (check.mode === "agentic") {
        const identity = repositoryReviewIdentity(paths[0], result);
        if (identity) identities.push([results.length, identity]);
        // Keep the captured evidence in the request store, not in an ever-growing report.
        if (result.reviewRequest) {
          const { path, requestId } = result.reviewRequest;
          result.reviewRequest = { path, requestId };
        }
      }
      result.collection = { target, tracked, unit: unit.unit, paths };
      results.push(result);
      progress?.result(result);
    }

    // A later rule can outlive an earlier verdict or a change in the selected inventory.
    await confirmExecutables(results);
    const current = !units.length || (await finalizeInventory(plan, selection, results));
    await confirmReviews(results, repositoryRoot, identities);
    return current ? results : withdrawResults(results);
  } finally {
    progress?.finish();
  }
}
