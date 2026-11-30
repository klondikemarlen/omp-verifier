import { createHash } from "node:crypto";

import { changedEntries, deliveryGit } from "#root/omp-plugin/delivery-git.js";
import { finalAssessmentResult, normalizeSemanticAssessment } from "#root/omp-plugin/semantic-assessment.js";

const PROVIDER = "marlens-skills-rules-and-tools";
const TEST_CHECKS = new Set([
  "marlens-rules:test-assertion-focus",
  "marlens-rules:test-fixture-api-alignment",
]);
const CHANGELOG = "CHANGELOG.md";
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_PRIOR_ASSESSMENT_BYTES = 12_000;

// Compare the actual serialized inputs (optional undefined fields are not retained).
function sameCapture(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function eligibleProviderAndTarget({ payload }) {
  const { check, generation, scope, standard } = payload;
  if (!TEST_CHECKS.has(check.id) || scope.automatic?.delivery?.reviewScope !== "final") return false;

  const provider = standard.sourceDetails;
  const target = scope.automatic.priorEvidenceTarget;
  return provider.package === PROVIDER && Boolean(provider.version)
    && Boolean(generation?.id) && SHA256.test(generation.digest) && Array.isArray(generation.packages)
    && generation.packages.some(entry => entry?.package === PROVIDER && entry.version === provider.version)
    && /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/[1-9][0-9]*$/.test(target?.url)
    && typeof target.targetBranch === "string" && target.targetBranch.length > 0;
}

export function priorAssessmentResultHash(stored, requestHash, result) {
  if (result?.status !== "PASS" || !eligibleProviderAndTarget(stored)) return undefined;

  return createHash("sha256").update(JSON.stringify([requestHash, result])).digest("hex");
}

function normalizedScope(scope) {
  const { automatic, ...selectors } = scope;
  const { delivery, ...automation } = automatic;
  const { headCommit, changedPaths, deletedPaths, lineRanges, removedLineRanges, ...deliveryMetadata } = delivery;
  if (![headCommit, delivery.baseCommit, delivery.mergeBaseCommit].every(commit => GIT_OBJECT_ID.test(commit))
    || delivery.comparisonCommit !== delivery.mergeBaseCommit
    || delivery.candidatePaths.length || delivery.wholeFilePaths.length || automatic.viewedPaths !== undefined
    || scope.changedPaths.includes(CHANGELOG)
    || delivery.renames?.some(rename => rename.from === CHANGELOG || rename.to === CHANGELOG)) {
    throw new Error("unsupported prior assessment delivery scope");
  }

  // The independent, unrestricted Git diff must prove this exact path is the only
  // inter-head change. Drop only its unselected delivery metadata, not any inputs.
  const withoutChangelog = paths => paths.filter(path => path !== CHANGELOG);
  const withoutChangelogRanges = ranges => Object.fromEntries(Object.entries(ranges).filter(([path]) => path !== CHANGELOG));
  return {
    ...selectors,
    automatic: {
      ...automation,
      delivery: {
        ...deliveryMetadata,
        changedPaths: withoutChangelog(changedPaths),
        deletedPaths: withoutChangelog(deletedPaths),
        lineRanges: withoutChangelogRanges(lineRanges),
        removedLineRanges: withoutChangelogRanges(removedLineRanges),
      },
    },
  };
}

function normalizedHunks(records, delivery, source) {
  return records.map(record => {
    const { path, reference, state, startLine, endLine, content } = record;
    if (path === CHANGELOG || record.source !== source || typeof content !== "string"
      || !Number.isSafeInteger(startLine) || startLine < 1
      || !Number.isSafeInteger(endLine) || endLine < startLine || record.partial !== true
      || (state !== "present" && state !== "deleted")) {
      throw new Error("unsupported prior assessment hunk evidence");
    }

    if (state === "deleted") {
      const formerPath = delivery.renames?.find(rename => rename.to === path)?.from ?? path;
      if (reference !== `${delivery.comparisonCommit}:${formerPath}`) {
        throw new Error("unverified comparison-side evidence reference");
      }

      return record;
    }

    if (reference !== `${delivery.headCommit}:${path}`) {
      throw new Error("unverified head-side evidence reference");
    }

    return { ...record, reference: `HEAD:${path}` };
  });
}

function normalizedContext(stored) {
  const { payload, runtime } = stored;
  const { context, scope } = payload;
  const { delivery } = scope.automatic;
  const { fingerprint, deliveryIdentity, changedCode, targetedContext, ...remainingContext } = context;
  const { reviewScope, baseRef, baseCommit, mergeBaseCommit, headCommit, comparisonCommit } = delivery;
  if (!SHA256.test(fingerprint) || fingerprint !== runtime.contextFingerprint
    || !sameCapture(deliveryIdentity, { reviewScope, baseRef, baseCommit, mergeBaseCommit, headCommit, comparisonCommit })) {
    throw new Error("unverified context identity");
  }

  if (payload.continuation || payload.missingContext.length || context.evidenceBudget.boundedBatch
    || context.evidenceBudget.rejections.length || context.sourceInventory.scope !== "delivery"
    || context.sourceInventory.complete !== true || context.evidenceTruncated.callers !== false
    || context.evidenceTruncated.siblings !== false || context.missingChangedPaths.length
    || context.missingContextPaths.length || context.missingGuidancePaths.length
    || context.externalContext?.length || context.unavailableSourceStates !== undefined
    || context.changedCodeCoverage !== undefined || !changedCode.length) {
    throw new Error("incomplete or unsupported prior assessment context");
  }

  return {
    ...remainingContext,
    changedCode: normalizedHunks(changedCode, delivery, "changed-code"),
    targetedContext: normalizedHunks(targetedContext, delivery, "supporting-hunk"),
  };
}

function normalizedRequest(stored) {
  const { payload, runtime } = stored;
  return {
    ...payload,
    requestId: undefined,
    nonce: undefined,
    priorAssessment: undefined,
    provider: { ...runtime, contextFingerprint: undefined },
    scope: normalizedScope(payload.scope),
    context: normalizedContext(stored),
  };
}

async function hasOnlyChangelogFixup(root, previousHead, currentHead) {
  if (previousHead === currentHead) return false;

  const ancestor = await deliveryGit(root, ["merge-base", previousHead, currentHead]);
  if (ancestor !== `${previousHead}\n`) return false;

  const entries = await changedEntries(root, [previousHead, currentHead]);
  if (entries.length !== 1) return false;

  const { path, oldPath, oldMode, newMode } = entries[0];
  return path === CHANGELOG && oldPath === CHANGELOG
    && /^(?:000000|100644|100755)$/.test(oldMode) && /^(?:000000|100644|100755)$/.test(newMode);
}

function rebindAssessment(result, prior, current) {
  if (!Array.isArray(result.citations) || !result.citations.length) return undefined;

  // Strip the canonical citation rendering so the packet can carry just the
  // historical narrative and freshly validated, current citation references.
  const suffix = finalAssessmentResult(prior, { ...result, rationale: "" }).evidence;
  if (!result.evidence.endsWith(suffix)) return undefined;

  const rationale = result.evidence.slice(0, -suffix.length);
  const citations = result.citations.map(citation => ({
    path: citation.path,
    line: citation.line,
    quote: citation.quote,
    // Accepted present citations omit state, but a hunk reference proves its side.
    state: citation.state ?? (citation.reference ? "present" : undefined),
  }));
  const assessment = {
    status: "PASS",
    summary: result.summary,
    rationale,
    nextCheck: result.nextCheck,
    citations,
    requestId: prior.requestId,
  };
  const original = normalizeSemanticAssessment(assessment, prior);
  if (!sameCapture(result, finalAssessmentResult(prior, original))) return undefined;

  const rebound = normalizeSemanticAssessment({ ...assessment, requestId: current.requestId }, current);
  const packet = {
    requestId: prior.requestId,
    headCommit: prior.scope.automatic.delivery.headCommit,
    summary: rebound.summary,
    evidence: rebound.rationale,
    citations: rebound.citations,
  };
  if (Buffer.byteLength(JSON.stringify(packet)) > MAX_PRIOR_ASSESSMENT_BYTES) return undefined;

  return packet;
}

export async function matchPriorAssessment(previous, current) {
  if (previous?.currentState.consumed !== true) return undefined;

  try {
    const { stored, currentState } = previous;
    const { finalResult, finalResultHash, requestHash } = currentState;
    if (!finalResultHash || finalResultHash !== priorAssessmentResultHash(stored, requestHash, finalResult)
      || !eligibleProviderAndTarget(current) || !sameCapture(normalizedRequest(stored), normalizedRequest(current))) {
      return undefined;
    }

    const prior = stored.payload;
    const next = current.payload;
    if (!await hasOnlyChangelogFixup(next.scope.repositoryRoot,
      prior.scope.automatic.delivery.headCommit, next.scope.automatic.delivery.headCommit)) {
      return undefined;
    }

    return rebindAssessment(finalResult, prior, next);
  } catch {
    // Prior evidence is optional. Uncertain Git, incomplete captures and damaged
    // assessment data all fall back to the full ordinary pending request.
    return undefined;
  }
}
