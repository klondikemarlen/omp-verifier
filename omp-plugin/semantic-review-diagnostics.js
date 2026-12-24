import { MAX_PREDECESSORS } from "#root/bin/runtime/review-storage.mjs";

export function unmatchedReviewDiagnostics({ requestId, checkId }, state) {
  if (requestId === state.requestId) return null;

  const history = state.reviewHistory;
  const index = history?.predecessors.findIndex((entry) => entry.requestId === requestId) ?? -1;
  if (index >= 0 && index < (history?.matchingPredecessors ?? 0)) return null;

  return {
    checkId,
    requestedId: requestId,
    currentId: null,
    status: "UNKNOWN",
    reason: "no-matching-review",
    settlement: null,
  };
}

export function diagnosticNextAction(superseded, phase) {
  if (superseded || phase === "reading-pages") return "resume-review";
  if (phase === "context-recovery") return "recover-context";
  if (phase === "awaiting-assessment") return "evaluate";

  return null;
}

export function preparationReason(previousCapture, automaticScope, reuseExisting) {
  if (!previousCapture) return "initial";
  if (!reuseExisting) return "fresh-preparation";

  const previousScope = previousCapture.stored?.payload.scope.automatic;
  if (previousScope?.delivery?.reviewScope === "commit" && automaticScope?.delivery?.reviewScope === "commit") {
    const before = previousScope.tipReviewTarget;
    const after = automaticScope.tipReviewTarget;
    if (!before && after) return "tip-target-confirmation-added";
    if (before && !after) return "tip-target-confirmation-removed";
    if (before?.url !== after?.url) return "tip-pull-request-changed";
    if (before?.targetBranch !== after?.targetBranch) return "tip-target-branch-changed";
  }

  return "evidence-scope-provider-or-policy-changed";
}

export function reviewTiming(diagnostics, observedAt) {
  const wallAgeMs = diagnostics ? Math.max(0, (diagnostics.completedAt ?? observedAt) - diagnostics.createdAt) : null;
  const coordinatorMs = diagnostics?.coordinatorMs ?? null;

  return {
    wallAgeMs,
    captureMs: diagnostics?.captureMs ?? null,
    coordinatorMs,
    unclassifiedMs: coordinatorMs === null ? null : Math.max(0, wallAgeMs - coordinatorMs),
    operations: diagnostics?.operations ?? null,
  };
}

function packetCost(packet) {
  const uniquePages = packet.deliveredPages?.length ?? 0;
  return {
    payloadBytes: packet.totalBytes,
    pages: packet.count,
    uniquePages,
    repeatedPages: Math.max(0, (packet.deliveries ?? uniquePages) - uniquePages),
  };
}

export function retireReviewPacket(state, presentation) {
  if (!presentation) {
    return;
  }

  const cost = packetCost(presentation);
  const earlier = state.earlierPacketCost;
  state.earlierPacketCost = {
    packets: (earlier?.packets ?? 0) + 1,
    payloadBytes: (earlier?.payloadBytes ?? 0) + cost.payloadBytes,
    pages: (earlier?.pages ?? 0) + cost.pages,
    uniquePages: (earlier?.uniquePages ?? 0) + cost.uniquePages,
    repeatedPages: (earlier?.repeatedPages ?? 0) + cost.repeatedPages,
  };
}

function reviewPackets(state, activeView) {
  const packets = [];
  let activePacketRecorded = false;
  function addPacket(presentation, batchIndex) {
    if (batchIndex === activeView.batchIndex && presentation.viewFingerprint === activeView.viewFingerprint) {
      activePacketRecorded = true;
    }
    packets.push({ batchIndex: batchIndex ?? null, ...packetCost(presentation) });
  }

  if (state.pagePresentation) {
    addPacket(state.pagePresentation);
  }
  for (const [index, presentation] of Object.entries(state.batchPagePresentations ?? {})) {
    addPacket(presentation, Number(index));
  }
  if (!activePacketRecorded) {
    addPacket(activeView, activeView.batchIndex);
  }
  return packets;
}

function lineageParent(diagnostics) {
  if (diagnostics?.renewalReason === "fresh-preparation") {
    return null;
  }
  return diagnostics?.previousRequestId ?? null;
}

function reviewCost(payload, state, activeView, timing) {
  const { scope } = payload;
  const delivery = scope.automatic?.delivery;
  return {
    requestId: state.requestId,
    previousRequestId: lineageParent(state.diagnostics),
    reason: state.diagnostics?.renewalReason ?? "unrecorded",
    runtimeGenerationId: payload.generation?.id ?? null,
    scope: {
      mode: scope.findingMode ?? null,
      reviewScope: delivery?.reviewScope ?? null,
      headCommit: delivery?.headCommit ?? null,
      baseCommit: delivery?.baseCommit ?? null,
      comparisonCommit: delivery?.comparisonCommit ?? null,
    },
    packets: reviewPackets(state, activeView),
    earlierPackets: state.earlierPacketCost ?? null,
    timing,
  };
}

function missingPredecessor(state) {
  const requestId = lineageParent(state.diagnostics);
  if (requestId) {
    return { requestId, reason: "not-recorded" };
  }
  return null;
}

export function retainReviewPredecessor({ payload, state, activeView, renewedAt }) {
  const previousHistory = state.reviewHistory;
  let predecessor = { requestId: state.requestId, unavailable: "not-recorded" };
  if (payload) {
    predecessor = reviewCost(payload, state, activeView, reviewTiming(state.diagnostics, renewedAt));
  }
  const predecessors = [predecessor, ...(previousHistory?.predecessors ?? [])];
  const evicted = predecessors[MAX_PREDECESSORS];
  if (evicted) {
    predecessors.length = MAX_PREDECESSORS;
    return { predecessors, unavailablePredecessor: { requestId: evicted.requestId, reason: "retention-limit" } };
  }
  return {
    predecessors,
    unavailablePredecessor: previousHistory ? previousHistory.unavailablePredecessor : missingPredecessor(state),
  };
}

export function reviewLineage(requestedId, payload, state, activeView, timing) {
  const predecessors = state.reviewHistory?.predecessors ?? [];
  const unavailablePredecessor = state.reviewHistory
    ? state.reviewHistory.unavailablePredecessor
    : missingPredecessor(state);
  const requestedPredecessor = predecessors.find(({ requestId }) => requestId === requestedId);
  let requestedRelation = "not-in-retained-lineage";
  if (requestedId === state.requestId) {
    requestedRelation = "current";
  } else if (requestedPredecessor?.unavailable) {
    requestedRelation = "unavailable-predecessor";
  } else if (requestedPredecessor) {
    requestedRelation = "predecessor";
  } else if (requestedId === unavailablePredecessor?.requestId) {
    requestedRelation = "unavailable-predecessor";
  }

  return {
    requestedRelation,
    current: reviewCost(payload, state, activeView, timing),
    predecessors,
    unavailablePredecessor,
  };
}
