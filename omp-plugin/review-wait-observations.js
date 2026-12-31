import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import { createRetainedSemanticStore } from "#root/omp-plugin/semantic-request-store.js";
import { createTimingAssessmentReader } from "#root/omp-plugin/timing-history.js";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const CHECK_ID = /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const TARGET_URL =
  /^https:\/\/[a-zA-Z0-9][a-zA-Z0-9.-]*(?:\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*){2,}\/(?:pull|-\/merge_requests)\/[1-9][0-9]*\/?$/;
const TERMINAL_STATUSES = new Set(["PASS", "FAIL", "BLOCKED", "ERROR"]);
const REVIEW_SCOPES = new Set(["commit", "final"]);
const SEPARATE_PREPARATIONS = new Set(["initial", "fresh-preparation"]);
const RENEWAL_REASONS = new Set([
  ...SEPARATE_PREPARATIONS,
  "tip-target-confirmation-added",
  "tip-target-confirmation-removed",
  "tip-pull-request-changed",
  "tip-target-branch-changed",
  "evidence-scope-provider-or-policy-changed",
  "evidence-or-provider-changed",
  "delivery-scope-changed",
  "supporting-range-evidence",
  "surrounding-evidence",
  "selector-limit-changed",
  "context-enrichment",
  "bounded-continuation",
]);
const MAX_LINEAGE_RECORDS = 17;

export async function createWaitObservationReader(cwd) {
  const runtimeRoot = process.env.OMP_VERIFIER_RUNTIME_ROOT || runtimePaths().root;
  const resolveStore = await createRetainedSemanticStore(cwd, runtimeRoot).catch(() => null);
  const stores = new Map();
  const readAssessments = createTimingAssessmentReader();

  return async ({ generation, checkId, requestId }) => {
    if (
      !resolveStore ||
      (generation !== null && !isUuid(generation)) ||
      typeof checkId !== "string" ||
      !CHECK_ID.test(checkId) ||
      !isUuid(requestId)
    ) {
      return [];
    }

    if (!stores.has(generation)) {
      stores.set(generation, resolveStore(generation));
    }
    const store = await stores.get(generation);
    if (!store) return [];

    const observations = await readLineage(store, { generation, checkId, requestId });
    const missingCompletions = new Set();
    for (const observation of observations) {
      if (observation.completedAt === null) {
        missingCompletions.add(observation.requestId);
      }
    }
    if (missingCompletions.size === 0) return observations;

    const assessments = await readAssessments(missingCompletions).catch(() => null);
    for (const observation of observations) {
      applyAssessmentMarker(observation, assessments?.get(observation.requestId));
    }
    return observations;
  };
}

async function readLineage(store, { generation, checkId, requestId }) {
  const state = await store.readState(checkId);
  const snapshots = retainedSnapshots(state, generation);
  const retainedSuccessors = new Map();
  const diagnostics = state?.diagnostics;
  addSuccessor(
    retainedSuccessors,
    state?.requestId,
    previousId(diagnostics?.previousRequestId, diagnostics?.renewalReason),
  );
  for (const snapshot of snapshots.values()) {
    addSuccessor(retainedSuccessors, snapshot.requestId, previousId(snapshot.previousRequestId, snapshot.reason));
  }

  const observations = new Map();
  const archivedParents = new Map();
  const candidates = new Set([requestId]);
  for (const candidateId of candidates) {
    const current = state?.requestId === candidateId ? state : null;
    const [stored, archive] = await Promise.all([
      store.readRequest(checkId, candidateId, current?.requestHash),
      store.readArchive(checkId, candidateId),
    ]);
    const capture = matchingCapture(stored, store.repositoryRoot, generation, checkId, candidateId);
    const currentResult = current?.consumed === true ? current.finalResult : null;
    const archivedResult = matchingResult(archive?.result, checkId, candidateId);
    const result = matchingResult(currentResult, checkId, candidateId) ?? archivedResult;
    const snapshot = snapshots.get(candidateId);
    if (capture || current || snapshot || result) {
      const observation = projectObservation({
        requestId: candidateId,
        generation,
        repositoryRoot: store.repositoryRoot,
        capture,
        current,
        snapshot,
        result,
      });
      if (capture && current && observation.status === "PENDING") {
        observation.running = await store.hasAssessmentLease(checkId, current);
      }
      observations.set(candidateId, observation);
      enqueue(candidates, observation.previousRequestId);
    }

    for (const successorId of retainedSuccessors.get(candidateId) ?? []) {
      enqueue(candidates, successorId);
    }
    if (archivedResult && isUuid(archive.supersededBy)) {
      archivedParents.set(archive.supersededBy, candidateId);
      enqueue(candidates, archive.supersededBy);
    }
  }

  const successors = new Map();
  for (const observation of observations.values()) {
    const archivedParent = archivedParents.get(observation.requestId);
    if (observation.previousRequestId === null && archivedParent && !SEPARATE_PREPARATIONS.has(observation.reason)) {
      observation.previousRequestId = archivedParent;
    }
    addSuccessor(successors, observation.requestId, observation.previousRequestId);
  }

  // Candidate lookup can encounter conflicting records. Only walk proven immediate edges.
  const connected = new Set([requestId]);
  const lineage = [];
  for (const id of connected) {
    const observation = observations.get(id);
    if (observation) {
      lineage.push(observation);
      enqueue(connected, observation.previousRequestId);
    }
    for (const successorId of successors.get(id) ?? []) {
      enqueue(connected, successorId);
    }
  }
  return lineage;
}

function retainedSnapshots(state, generation) {
  const snapshots = new Map();
  const predecessors = state?.reviewHistory?.predecessors;
  if (!Array.isArray(predecessors)) return snapshots;

  for (const snapshot of predecessors.slice(0, MAX_LINEAGE_RECORDS)) {
    if (
      isUuid(snapshot?.requestId) &&
      (snapshot.unavailable === "not-recorded" || snapshot.runtimeGenerationId === generation)
    ) {
      snapshots.set(snapshot.requestId, snapshot);
    }
  }
  return snapshots;
}

function matchingCapture(stored, repositoryRoot, generation, checkId, requestId) {
  const { payload } = stored ?? {};
  if (
    payload?.requestId === requestId &&
    payload.check?.id === checkId &&
    payload.scope?.repositoryRoot === repositoryRoot &&
    (payload.generation?.id ?? null) === generation
  ) {
    return stored;
  }
  return null;
}

function matchingResult(result, checkId, requestId) {
  if (result?.id === checkId && result.evaluation?.requestId === requestId && TERMINAL_STATUSES.has(result.status)) {
    return result;
  }
  return null;
}

function projectObservation({ requestId, generation, repositoryRoot, capture, current, snapshot, result }) {
  const automatic = capture?.payload.scope.automatic;
  const resultScope = result?.scope?.repositoryRoot === repositoryRoot ? result.scope : null;
  const scope = automatic?.delivery ?? resultScope ?? snapshot?.scope;
  const diagnostics = capture?.diagnostics;
  const currentDiagnostics = current?.diagnostics;
  const reason = diagnostics?.renewalReason ?? currentDiagnostics?.renewalReason ?? snapshot?.reason;
  let status = result?.status ?? null;
  if (status === null && current?.consumed === false) {
    status = "PENDING";
  }

  const createdAt = timestamp(diagnostics?.createdAt ?? currentDiagnostics?.createdAt);
  let completedAt = null;
  if (TERMINAL_STATUSES.has(status)) {
    completedAt = timestamp(currentDiagnostics?.completedAt, createdAt);
  }

  const captureMs = diagnostics?.captureMs ?? currentDiagnostics?.captureMs ?? snapshot?.timing?.captureMs;
  const predecessor =
    diagnostics?.previousRequestId ?? currentDiagnostics?.previousRequestId ?? snapshot?.previousRequestId;
  return {
    requestId,
    previousRequestId: predecessor === requestId ? null : previousId(predecessor, reason),
    reason: RENEWAL_REASONS.has(reason) ? reason : null,
    generation,
    headCommit: commit(scope?.headCommit),
    baseCommit: commit(scope?.baseCommit),
    comparisonCommit: commit(scope?.comparisonCommit),
    reviewScope: REVIEW_SCOPES.has(scope?.reviewScope) ? scope.reviewScope : null,
    target: capture ? capturedTarget(automatic) : undefined,
    createdAt,
    captureMs: Number.isFinite(captureMs) && captureMs >= 0 ? captureMs : null,
    lastOperationAt: timestamp(currentDiagnostics?.lastOperationAt, createdAt),
    completedAt,
    status,
  };
}

function capturedTarget(automatic) {
  const target = automatic?.tipReviewTarget ?? automatic?.priorEvidenceTarget;
  if (target == null) return null;

  const { url, targetBranch } = target;
  if (
    typeof url !== "string" ||
    !TARGET_URL.test(url) ||
    typeof targetBranch !== "string" ||
    !targetBranch ||
    /[\s\p{Cc}]/u.test(targetBranch)
  ) {
    return undefined;
  }
  return { url, targetBranch };
}

function applyAssessmentMarker(observation, marker) {
  if (observation.completedAt !== null || !marker) return;

  if (TERMINAL_STATUSES.has(observation.status) && marker.status !== observation.status) return;

  const completedAt = timestamp(marker.completedAt, observation.createdAt);
  if (completedAt !== null) {
    observation.status = marker.status;
    observation.completedAt = completedAt;
  }
}

function previousId(requestId, reason) {
  if (SEPARATE_PREPARATIONS.has(reason) || !isUuid(requestId)) return null;

  return requestId;
}

function addSuccessor(successors, requestId, previousRequestId) {
  if (!isUuid(requestId) || !previousRequestId || requestId === previousRequestId) return;

  if (!successors.has(previousRequestId)) {
    successors.set(previousRequestId, []);
  }
  successors.get(previousRequestId).push(requestId);
}

function enqueue(ids, requestId) {
  if (requestId && ids.size < MAX_LINEAGE_RECORDS) {
    ids.add(requestId);
  }
}

function isUuid(value) {
  return typeof value === "string" && UUID.test(value);
}

function commit(value) {
  return typeof value === "string" && COMMIT.test(value) ? value : null;
}

function timestamp(value, earliest = null) {
  return Number.isSafeInteger(value) && value >= (earliest ?? 0) ? value : null;
}
