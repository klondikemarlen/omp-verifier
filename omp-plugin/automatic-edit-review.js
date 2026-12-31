import { addEditEvidence, priorDraftContext } from "#root/omp-plugin/automatic-edit-evidence.js";
import { validateFreshness } from "#root/omp-plugin/semantic-request-freshness.js";
import { captureRequest } from "#root/omp-plugin/semantic-request-lifecycle.js";
import { finalAssessmentResult, normalizeSemanticAssessment } from "#root/omp-plugin/semantic-assessment.js";
import { MAX_INVENTORY_FILE_BYTES } from "#root/omp-plugin/semantic-project-source.js";

// Edit feedback is advisory and must never replace a saved manual or delivery request.
export async function captureEditReview(check, repositoryRoot, changedPaths, baseline, investigate) {
  const previousContext = priorDraftContext(check.id, changedPaths, baseline);
  const { payload: captured, stored } = await captureRequest({
    check,
    repositoryRoot,
    changedPaths,
    contextPaths: [],
    previousContext,
    maxSourceBytes: MAX_INVENTORY_FILE_BYTES,
    includeReferenceGuides: investigate,
    exactChangedPaths: true,
  });
  // Freshness uses the original capture. Only the worker sees the comparison.
  const context = editEvidence(captured.context, captured.standard.requiredContext);
  const missingContext = [...captured.missingContext];
  const payload = { ...captured, context, missingContext };
  const guidance = await addEditEvidence(payload, baseline);
  const verifyFreshness = () =>
    validateFreshness({
      checkId: check.id,
      repositoryRoot,
      stored,
      includeReferenceGuides: investigate,
      exactChangedPaths: true,
    });

  function assessCaptured(assessment, context = payload.context) {
    const reviewed = { ...payload, context };
    const normalized = normalizeSemanticAssessment(assessment, reviewed, {});
    return finalAssessmentResult(reviewed, normalized, {});
  }

  return {
    payload,
    guidance,
    sourceInventory: captured.context.sourceInventory,
    verifyFreshness,
    assessCaptured,
    async assess(assessment, context) {
      await verifyFreshness();
      return assessCaptured(assessment, context);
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
