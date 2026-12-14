import { isDeepStrictEqual } from "node:util";

const REQUEST_EVIDENCE_FIELDS = ["standard", "priorAssessment"];

export function retainedReviewEvidence(previousPayload, nextPayload) {
  const requestEvidence = compareEvidenceFields(previousPayload, nextPayload, REQUEST_EVIDENCE_FIELDS);
  const contextSections = Object.keys(previousPayload.context);
  const contextEvidence = compareEvidenceFields(previousPayload.context, nextPayload.context, contextSections);

  return {
    requestId: previousPayload.requestId,
    unchanged: requestEvidence.unchanged,
    unchangedContext: contextEvidence.unchanged,
    removed: requestEvidence.removed,
    removedContext: contextEvidence.removed,
  };
}

export function projectRenewedReview(result, retainedEvidence) {
  if (!retainedEvidence) return result;

  const reviewRequest = {
    ...result.reviewRequest,
    retainedEvidence,
  };

  for (const field of retainedEvidence.unchanged) {
    delete reviewRequest[field];
  }

  if (retainedEvidence.unchangedContext.length) {
    const context = { ...reviewRequest.context };

    for (const section of retainedEvidence.unchangedContext) {
      delete context[section];
    }

    reviewRequest.context = context;
  }

  return {
    ...result,
    reviewRequest,
  };
}

function compareEvidenceFields(previous, next, fields) {
  const unchanged = [];
  const removed = [];

  for (const field of fields) {
    if (field === "fingerprint" || !Object.hasOwn(previous, field)) continue;

    if (!Object.hasOwn(next, field)) {
      removed.push(field);
    } else if (isDeepStrictEqual(previous[field], next[field])) {
      unchanged.push(field);
    }
  }

  return {
    unchanged,
    removed,
  };
}
