import { createWaitObservationReader } from "#root/omp-plugin/review-wait-observations.js";
import { readTimingRuns } from "#root/omp-plugin/timing-history.js";

const RUN_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const TERMINAL_STATUSES = new Set(["PASS", "FAIL", "BLOCKED", "ERROR"]);
const SCOPE_FIELDS = ["generation", "headCommit", "baseCommit", "comparisonCommit", "reviewScope"];

export async function explainReviewWait(cwd, selector) {
  const isRunId = typeof selector === "string" && RUN_ID.test(selector);
  if (!isRunId && !(typeof selector === "string" && COMMIT.test(selector))) {
    throw new TypeError("Expected an exact timing run ID or full commit SHA.");
  }

  const report = { selector, matchedBy: isRunId ? "run" : "head", runs: [], checks: [] };
  const history = await readTimingRuns(cwd, 50);
  const selectedRun = isRunId ? history.find((run) => run.id === selector) : undefined;
  if (history.length === 0 || (isRunId && !selectedRun)) {
    return report;
  }

  const readObservation = await createWaitObservationReader(cwd);
  const readOrigin = cacheRecordedOrigins(readObservation);
  const selectedHeads = new Set();
  if (selectedRun) {
    for (const check of selectedRun.checks) {
      const { origin } = await readOrigin(selectedRun, check);
      const headCommit = origin?.headCommit ?? check.finalReview?.headCommit;
      if (headCommit) selectedHeads.add(headCommit);
    }
  } else {
    selectedHeads.add(selector);
  }

  const checks = new Map();
  const activity = { parent: "unknown", running: [], latestAssessment: null };
  const selectedRequests = new Set();
  for (const run of history) {
    const isSelectedRun = run === selectedRun;
    if (!isSelectedRun && selectedHeads.size === 0) continue;

    let isRelatedRun = isSelectedRun;
    for (const check of run.checks) {
      const { origin, observations } = await readOrigin(run, check);
      if (!isSelectedRun && !selectedHeads.has(origin?.headCommit ?? check.finalReview?.headCommit)) continue;

      isRelatedRun = true;
      const group = checks.get(check.id) ?? { invocations: [], requests: new Map(), boundaries: new Map() };
      checks.set(check.id, group);
      const { requestId = null, status, durationMs, finalReview } = check;
      group.invocations.push({
        runId: run.id,
        generation: run.generation,
        requestId,
        status,
        durationMs,
        ...(finalReview ? { finalReview } : {}),
      });
      if (origin) {
        const selected = !isRunId || isSelectedRun;
        collectLineage(group, origin, observations, (request) => {
          if (!selected || selectedRequests.has(request)) return;
          selectedRequests.add(request);
          recordActivity(activity, check.id, request);
        });
      } else if (requestId) {
        const unavailable = {
          requestId,
          previousRequestId: null,
          reason: null,
          generation: run.generation,
          headCommit: null,
          baseCommit: null,
          comparisonCommit: null,
          reviewScope: null,
          createdAt: null,
          captureMs: null,
          lastOperationAt: null,
          completedAt: null,
          status: null,
        };
        group.requests.set(requestKey(unavailable), describeRequest(unavailable, new Map()));
      }
    }

    if (isRelatedRun) {
      const { id, command, startedAt, coordinatorMs, generation, cancelledAfterMs, cancellationSignal } = run;
      report.runs.push({ id, command, startedAt, coordinatorMs, generation, cancelledAfterMs, cancellationSignal });
    }
  }

  for (const [checkId, group] of checks) {
    const handles = new Set();
    // History is newest first; mark repetitions relative to the earliest retained invocation.
    for (let index = group.invocations.length - 1; index >= 0; index--) {
      const invocation = group.invocations[index];
      if (!invocation.requestId) continue;

      const key = requestKey(invocation);
      invocation.repeated = handles.has(key);
      handles.add(key);
    }

    report.checks.push({
      checkId,
      invocations: group.invocations,
      requests: [...group.requests.values()],
      boundaries: [...group.boundaries.values()],
    });
  }

  report.activity = activity;
  return report;
}

function recordActivity(activity, checkId, { requestId, status, completedAt, pickup }) {
  if (pickup === "running") activity.running.push({ checkId, requestId });
  if (completedAt !== null && (!activity.latestAssessment || completedAt > activity.latestAssessment.completedAt)) {
    activity.latestAssessment = { checkId, requestId, status, completedAt };
  }
}

function cacheRecordedOrigins(readObservation) {
  const byHandle = new Map();
  const unavailable = { origin: undefined, observations: [] };
  return async (run, { id: checkId, requestId }) => {
    if (!requestId) return unavailable;

    const key = `${run.generation}:${checkId}:${requestId}`;
    if (!byHandle.has(key)) {
      const observations = await readObservation({ generation: run.generation, checkId, requestId });
      const origin = observations.find((entry) => entry.requestId === requestId && entry.generation === run.generation);
      byHandle.set(key, { origin, observations });
    }

    return byHandle.get(key);
  };
}

function requestKey({ generation, requestId }) {
  return `${generation}:${requestId}`;
}

function collectLineage(group, origin, observations, observe) {
  const byId = new Map(observations.map((request) => [request.requestId, request]));
  const successors = new Map();
  for (const request of observations) {
    if (!request.previousRequestId) continue;

    const siblings = successors.get(request.previousRequestId) ?? [];
    siblings.push(request);
    successors.set(request.previousRequestId, siblings);
  }

  const visited = new Set();
  const related = [origin];
  for (const request of related) {
    if (visited.has(request.requestId)) continue;

    visited.add(request.requestId);
    const key = requestKey(request);
    if (!group.requests.has(key)) {
      group.requests.set(key, describeRequest(request, byId));
    }

    observe(group.requests.get(key));

    const predecessor = byId.get(request.previousRequestId);
    if (predecessor) {
      followEdge(predecessor, request, predecessor);
    }

    for (const successor of successors.get(request.requestId) ?? []) {
      followEdge(request, successor, successor);
    }
  }

  function followEdge(from, to, neighbor) {
    const changes = scopeChanges(from, to);
    if (changes.length === 0) {
      if (!visited.has(neighbor.requestId)) {
        related.push(neighbor);
      }
      return;
    }

    const key = `${requestKey(from)}>${requestKey(to)}`;
    group.boundaries.set(key, {
      from: requestIdentity(from),
      to: requestIdentity(to),
      reason: to.reason,
      changes,
    });
  }
}

function scopeChanges(from, to) {
  const changes = SCOPE_FIELDS.filter((field) => from[field] != null && to[field] != null && from[field] !== to[field]);
  const { target: before } = from;
  const { target: after } = to;
  if (
    before !== undefined &&
    after !== undefined &&
    (before?.url !== after?.url || before?.targetBranch !== after?.targetBranch)
  ) {
    changes.push("target");
  }
  if (
    before === undefined ||
    after === undefined ||
    SCOPE_FIELDS.some((field) => from[field] == null || to[field] == null)
  ) {
    changes.push("identity-unknown");
  }
  if (changes.length === 0 && to.reason === "delivery-scope-changed") {
    changes.push("delivery-scope");
  }
  return changes;
}

function requestIdentity({ requestId, generation, headCommit, baseCommit, comparisonCommit, reviewScope, target }) {
  return { requestId, generation, headCommit, baseCommit, comparisonCommit, reviewScope, target };
}

function describeRequest(request, byId) {
  const { previousRequestId, reason, status, createdAt, captureMs, lastOperationAt, completedAt } = request;
  let relationship = "unknown";
  if (reason === "initial") {
    relationship = "initial";
  } else if (previousRequestId) {
    relationship = "renewal";
  } else if (reason === "fresh-preparation") {
    relationship = "separate-preparation";
  }

  let elapsedToAssessmentMs = null;
  if (TERMINAL_STATUSES.has(status) && completedAt !== null) {
    elapsedToAssessmentMs = assessmentElapsed(request, byId);
  }

  return {
    ...requestIdentity(request),
    pickup: status === "PENDING" ? (request.running ? "running" : "unconfirmed") : null,
    previousRequestId,
    reason,
    relationship,
    status,
    createdAt,
    captureMs,
    lastOperationAt,
    completedAt,
    elapsedToAssessmentMs,
  };
}

function assessmentElapsed(request, byId) {
  const { completedAt } = request;
  if (request.createdAt !== null && request.createdAt > completedAt) return null;

  let earliest = request.createdAt;
  const visited = new Set([request.requestId]);
  let successor = request;
  let predecessor = byId.get(successor.previousRequestId);
  while (predecessor && !visited.has(predecessor.requestId) && scopeChanges(predecessor, successor).length === 0) {
    if (
      predecessor.createdAt !== null &&
      predecessor.createdAt <= completedAt &&
      (earliest === null || predecessor.createdAt <= earliest)
    ) {
      earliest = predecessor.createdAt;
    }
    visited.add(predecessor.requestId);
    successor = predecessor;
    predecessor = byId.get(successor.previousRequestId);
  }

  return earliest === null ? null : completedAt - earliest;
}

export function formatReviewWait(report) {
  const title = `Review waits for ${report.matchedBy} ${report.selector}`;
  if (report.runs.length === 0) {
    return `${title}\nNo matching run in retained timing history. Head matching requires a retained original request.\n`;
  }

  const lines = [title, "Parent job: unknown. Coordinator times and check results do not establish job completion."];
  const { running, latestAssessment } = report.activity;
  for (const { checkId, requestId } of running) {
    lines.push(`Reviewer running: ${checkId} · ${requestId} (lease held)`);
  }
  if (!running.length) lines.push("No active reviewer confirmed.");
  if (latestAssessment) {
    const { checkId, requestId, status, completedAt } = latestAssessment;
    lines.push(`Latest recorded assessment: ${status} ${checkId} at ${formatTimestamp(completedAt)} · ${requestId}`);
  } else {
    lines.push("No timed assessment recorded.");
  }

  lines.push("", "Coordinator invocations (newest first):");
  for (const run of report.runs) {
    let timing = `coordinator ${formatDuration(run.coordinatorMs)}`;
    if (run.cancellationSignal) {
      timing += `, cancelled after ${formatDuration(run.cancelledAfterMs)} (${run.cancellationSignal})`;
    }
    lines.push(
      `  ${run.id} ${run.command} at ${formatTimestamp(run.startedAt)}: ${timing}; generation ${run.generation ?? "unknown"}`,
    );
  }

  if (report.checks.length === 0) {
    lines.push("No check observations retained for this run.");
  }

  for (const check of report.checks) {
    lines.push("", check.checkId);
    for (const invocation of check.invocations) {
      let request = invocation.requestId ?? "no review handle recorded";
      if (invocation.repeated) {
        request += " (same handle reused)";
      }
      lines.push(
        `  Run ${invocation.runId}: ${request}; ${invocation.status}, check ${formatDuration(invocation.durationMs)}`,
      );
      if (invocation.finalReview) {
        const { headCommit, baseCommit, comparisonCommit } = invocation.finalReview;
        lines.push(`    Final review: head ${headCommit}; base ${baseCommit}; comparison ${comparisonCommit}.`);
      }
    }
    for (const request of check.requests) {
      let relationship = "preparation unknown";
      if (request.relationship === "renewal") {
        relationship = `renewed from ${request.previousRequestId}`;
      } else if (request.relationship === "initial") {
        relationship = "initial preparation";
      } else if (request.relationship === "separate-preparation") {
        relationship = "separate preparation";
      }
      const reason = request.reason ?? "reason unknown";
      lines.push(`  ${request.requestId}: ${relationship} (${reason}); ${formatIdentity(request)}`);
      lines.push(
        `    Capture ${formatDuration(request.captureMs)}; last recorded operation ${formatTimestamp(request.lastOperationAt)}; recorded status ${request.status ?? "unknown"}.`,
      );
      lines.push(
        `    Assessment recorded at ${formatTimestamp(request.completedAt)}; elapsed to assessment ${formatDuration(request.elapsedToAssessmentMs)}.`,
      );
    }
    for (const boundary of check.boundaries) {
      lines.push(`  Boundary (${boundary.changes.join(", ")}; ${boundary.reason ?? "reason unknown"}):`);
      lines.push(`    ${boundary.from.requestId} (${formatIdentity(boundary.from)})`);
      lines.push(`    → ${boundary.to.requestId} (${formatIdentity(boundary.to)})`);
    }
  }

  lines.push("", "Queue and provider waits: unknown. Overlapping durations are not added.");
  return `${lines.join("\n")}\n`;
}

function formatIdentity({ generation, headCommit, baseCommit, comparisonCommit, reviewScope, target }) {
  let targetDescription = "unknown";
  if (target === null) {
    targetDescription = "unconfirmed";
  } else if (target !== undefined) {
    targetDescription = `${target.url} → ${target.targetBranch}`;
  }
  return `generation ${generation ?? "unknown"}; head ${headCommit ?? "unknown"}; base ${baseCommit ?? "unknown"}; comparison ${comparisonCommit ?? "unknown"}; scope ${reviewScope ?? "unknown"}; target ${targetDescription}`;
}

function formatDuration(ms) {
  if (ms == null) return "unknown";
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  return `${(ms / 1_000).toFixed(3)} s`;
}

function formatTimestamp(ms) {
  if (ms == null || ms > 8_640_000_000_000_000) return "unknown";
  return new Date(ms).toISOString();
}
