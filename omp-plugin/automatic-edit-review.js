import { addEditEvidence, editComparison } from "#root/omp-plugin/automatic-edit-evidence.js";
import { validateFreshness } from "#root/omp-plugin/semantic-request-freshness.js";
import { captureRequest } from "#root/omp-plugin/semantic-request-lifecycle.js";
import { finalAssessmentResult, normalizeSemanticAssessment } from "#root/omp-plugin/semantic-assessment.js";
import { MAX_INVENTORY_FILE_BYTES } from "#root/omp-plugin/semantic-project-source.js";

// Edit feedback is advisory and must never replace a saved manual or delivery request.
export async function captureEditReview(check, repositoryRoot, changedPaths, baseline) {
  const comparison = await editComparison(check.id, changedPaths, baseline);
  const { payload: captured, stored } = await captureRequest({
    check,
    repositoryRoot,
    changedPaths,
    contextPaths: [],
    previousContext: comparison?.previousContext,
    maxSourceBytes: MAX_INVENTORY_FILE_BYTES,
  });
  const guidance = addEditEvidence(captured, comparison);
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
