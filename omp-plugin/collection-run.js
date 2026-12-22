import { isDeepStrictEqual } from "node:util";

import { collectionPlan } from "#root/omp-plugin/collection-plan.js";
import { assessSemanticRequest } from "#root/omp-plugin/manual-assessment.js";
import { verificationCancellationSignal } from "#root/omp-plugin/run-timings.js";
import { readSemanticDiagnostics } from "#root/omp-plugin/semantic-evaluations.js";
import { requestBlock } from "#root/omp-plugin/semantic-request-errors.js";
import { selectedRequestPath } from "#root/omp-plugin/semantic-request-store.js";
import { obsoleteVerificationResult } from "#root/omp-plugin/verification-freshness.js";
import { runCollectionUnit } from "#root/omp-plugin/verifications.js";

async function checkUnit(unit, cwd, options) {
  try {
    const result = await runCollectionUnit(unit, cwd, options);
    if (!result.reviewRequest) return result;

    // Keep the evidence in the request store, not in an ever-growing report.
    const { path, requestId } = result.reviewRequest;
    result.reviewRequest = { path, requestId };
    if (!options.model) return result;

    verificationCancellationSignal()?.throwIfAborted();
    const assessed = await assessSemanticRequest({
      cwd,
      requestPath: path,
      model: options.model,
      handoff: options.handoff,
      onDispatch: () => verificationCancellationSignal()?.throwIfAborted(),
    });
    return { ...assessed, scope: result.scope };
  } catch (error) {
    verificationCancellationSignal()?.throwIfAborted();
    return {
      id: unit.check.id,
      status: "BLOCKED",
      summary: "Could not verify selected inputs",
      evidence: error.message,
    };
  }
}

async function confirmReviews(results, cwd) {
  for (const [index, result] of results.entries()) {
    verificationCancellationSignal()?.throwIfAborted();
    const { id, collection, reviewRequest, evaluation } = result;
    try {
      if (reviewRequest) {
        const state = await readSemanticDiagnostics({ cwd, requestPath: reviewRequest.path });
        if (state.currentId !== reviewRequest.requestId || state.status !== "PENDING") {
          results[index] = { ...obsoleteVerificationResult(id), collection };
        }
      } else if (evaluation?.mode === "agentic" && ["PASS", "FAIL"].includes(result.status)) {
        const requestPath = await selectedRequestPath(cwd, id, evaluation.requestId, collection.paths[0]);
        const current = await assessSemanticRequest({ cwd, requestPath, retainedOnly: true });
        if (current.status !== result.status) results[index] = { ...current, collection };
      }
    } catch (error) {
      results[index] = { ...requestBlock(id, error), collection };
    }
  }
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
      summary: "Could not recheck the tracked inventory",
      evidence: error.message,
      nextCheck: "Restore access to the checkout and rerun the same command.",
      collection: { target: plan.target, tracked: plan.tracked, unit: "unsupported", paths: [] },
    });
  }
  if (isDeepStrictEqual(plan, current)) return results;

  for (const blocker of current?.results ?? []) {
    if (blocker.status !== "BLOCKED" || plan.results.some((previous) => isDeepStrictEqual(previous, blocker))) continue;
    results.push({
      ...blocker,
      nextCheck: blocker.nextCheck ?? "Restore the selected inputs and rerun the same command.",
      collection: { target: plan.target, tracked: current.tracked, unit: "unsupported", paths: [] },
    });
  }
  return results.map((result) => {
    if (result.status === "BLOCKED") return result;
    const { id, collection, reviewRequest } = result;
    return { ...obsoleteVerificationResult(id), collection, reviewRequest };
  });
}

export async function runCollection(plan, selection, options, progress) {
  const { repositoryRoot, units, tracked, target } = plan;
  const results = plan.results.map((result) => ({
    ...result,
    collection: {
      target,
      tracked,
      unit: "unsupported",
      paths: result.scope?.changedPaths ?? result.matches?.map((match) => match.path) ?? [],
    },
  }));
  const reviews = units.filter(({ check }) => check.mode === "agentic").length;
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
      result.collection = { target, tracked, unit: unit.unit, paths };
      results.push(result);
      progress?.result(result);
    }

    // A later rule can outlive an earlier verdict or a change in the selected inventory.
    if (reviews) await confirmReviews(results, repositoryRoot);
    return units.length ? await finalizeInventory(plan, selection, results) : results;
  } finally {
    progress?.finish();
  }
}
