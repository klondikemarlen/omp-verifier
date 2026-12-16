import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { hashTimingToolCallId, saveTimingRun } from "#root/omp-plugin/timing-history.js";
import { isCurrentFinding, observeScopedFinding, scopedFinding } from "#root/omp-plugin/verification-progress.js";

// A manual run dispatches checks concurrently. Keep their clocks independent
// and avoid threading analytics state through the verification/selection APIs.
const activeRun = new AsyncLocalStorage();
const timedOutResults = new WeakSet();
const coordinatorPath = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));

function isCoordinator() {
  if (!process.argv[1]) {
    return false;
  }

  try {
    return realpathSync(process.argv[1]) === coordinatorPath;
  } catch {
    return false;
  }
}

export function verificationCancellationSignal() {
  return activeRun.getStore()?.signal;
}

export function markVerificationTimeout(result) {
  // Record the coordinator's observation without changing the verdict payload.
  timedOutResults.add(result);
  return result;
}

function createTimingPublisher(cwd, run) {
  let writing;
  let pending = false;
  let publishedFinding;

  async function flush() {
    while (pending) {
      pending = false;
      // There is only one write in flight. Changes that arrive during it
      // share the next snapshot, with no queue of obsolete records.
      const snapshot = {
        ...run,
        checks: [...run.checks],
      };
      const replaceFinding = snapshot.finding !== publishedFinding;
      publishedFinding = snapshot.finding;
      try {
        await saveTimingRun(cwd, snapshot, { replaceFinding });
      } catch {
        // Timing/progress storage is optional.
      }
    }
    writing = undefined;
  }

  return function publish() {
    pending = true;
    writing ??= Promise.resolve().then(flush);
    return writing;
  };
}

export async function publishVerificationFinding(result) {
  const context = activeRun.getStore();
  if (context?.run.command !== "automatic" || context.closed) return;

  const { run, progress, publish } = context;
  if (!run.toolCallIdHash && !progress?.findingChanged) return;

  const finding = scopedFinding(result);
  if (!finding) return;

  function withdraw() {
    if (context.finding !== finding) return;

    context.finding = undefined;
    context.findingDispose = undefined;
    progress.findingChanged(undefined, { stale: true });
    if (run.finding === finding) {
      run.finding = undefined;
      publish();
    }
  }

  // The widget revalidates its own view of the sidecar before displaying it.
  // With CLI progress, also watch inputs while the provisional line is visible.
  let dispose;
  if (progress?.findingChanged) {
    dispose = await observeScopedFinding(finding, withdraw);
    if (!dispose) return;
  } else if (!(await isCurrentFinding(finding))) {
    return;
  }

  if (context.closed) {
    dispose?.();
    return;
  }

  context.findingDispose?.();
  context.findingDispose = dispose;
  context.finding = finding;
  progress?.findingChanged?.(finding);
  if (run.toolCallIdHash) {
    run.finding = finding;
    publish();
  }
}

export async function timeVerificationRun(cwd, command, execute, progress) {
  const runStarted = performance.now();
  const run = {
    id: randomUUID(),
    command,
    startedAt: Date.now(),
    coordinatorMs: null,
    generation: process.env.OMP_VERIFIER_GENERATION ? JSON.parse(process.env.OMP_VERIFIER_GENERATION).id : null,
    checks: [],
  };
  if (command === "automatic") {
    run.toolCallIdHash = hashTimingToolCallId(process.env.PI_TOOL_CALL_ID);
  }

  const cancellation = isCoordinator() ? new AbortController() : null;
  const publish = createTimingPublisher(cwd, run);
  let interruption;
  const context = { run, publish, progress, runStarted, signal: cancellation?.signal, closed: false };
  let findingCleanup;

  function closeFinding() {
    context.closed = true;
    context.findingDispose?.();
    context.findingDispose = undefined;
    if (context.finding) {
      context.finding = undefined;
      progress?.findingChanged?.(undefined);
    }
    if (run.finding) {
      run.finding = undefined;
      findingCleanup = publish();
    }
  }

  function stopObserving() {
    process.off("SIGINT", observeCancellation);
    process.off("SIGTERM", observeCancellation);
  }

  async function observeCancellation(signal) {
    if (interruption) return;

    // Only the signal exit can finish this invocation. Provider settlement
    // while analytics is being saved must not resume the CLI reporter.
    interruption = new Promise(() => {});
    run.coordinatorMs = null;
    run.cancelledAfterMs = Math.round(performance.now() - runStarted);
    run.cancellationSignal = signal;
    closeFinding();
    progress?.cancelled(signal, run.cancelledAfterMs);
    cancellation.abort();
    await publish();
    stopObserving();
    process.kill(process.pid, signal);
  }

  if (cancellation) {
    process.on("SIGINT", observeCancellation);
    process.on("SIGTERM", observeCancellation);
  }

  try {
    progress?.started();
    const execution = activeRun.run(context, execute);
    publish();
    const results = await execution;
    if (interruption) {
      return interruption;
    }

    closeFinding();
    run.coordinatorMs = Math.round(performance.now() - runStarted);
    recordUnexecutedChecks(run, results);
    await publish();
    if (interruption) {
      return interruption;
    }

    progress?.finished(run.coordinatorMs, run.id);
    return results;
  } catch (error) {
    if (interruption) {
      return interruption;
    }

    throw error;
  } finally {
    closeFinding();
    if (findingCleanup) await findingCleanup;
    if (cancellation && !interruption) stopObserving();
  }
}

function recordUnexecutedChecks(run, results) {
  // Selection blockers, suppressed matches, and retained handoff findings
  // can be reported without executing a check during this invocation.
  for (const result of results) {
    if (!run.checks.some((check) => check.id === result.id && (check.status === result.status || result.stale))) {
      // An unmatched manual selector is arbitrary caller input, not an installed check ID.
      const id = run.command === "verify" ? "unidentified" : result.id;
      run.checks.push(checkObservation(id, result, null));
    }
  }
}

export function recordRestoredCheck(result) {
  const context = activeRun.getStore();
  if (!context) return;

  context.run.checks.push(checkObservation(result.id, result, null));
  context.progress?.checkRestored?.(result);
  context.publish();
}

export async function timeVerificationCheck(id, execute, timeoutMs) {
  const context = activeRun.getStore();
  if (!context) {
    return execute();
  }

  const { run, signal, publish, progress, runStarted } = context;
  signal?.throwIfAborted();
  const started = performance.now();
  const startedAt = Date.now();
  const execution = execute();
  const observation = {
    id,
    status: "STARTED",
    startedAt,
    durationMs: null,
  };
  if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0) {
    observation.timeoutMs = timeoutMs;
  }
  const index = run.checks.push(observation) - 1;
  progress?.checkStarted(observation, Math.round(started - runStarted));
  publish();

  const result = await execution;
  signal?.throwIfAborted();
  const durationMs = Math.round(performance.now() - started);
  const returnedCheck = checkObservation(id, result, durationMs);
  const completed = {
    ...observation,
    ...returnedCheck,
  };
  if (observation.timeoutMs !== undefined && timedOutResults.has(result)) {
    completed.timedOut = true;
  }
  run.checks[index] = completed;
  progress?.checkReturned(completed);
  publish();
  return result;
}

function checkObservation(id, result, durationMs) {
  const observation = {
    id,
    status: result?.status ?? "N/A",
    durationMs,
  };
  if (result?.reviewRequest?.requestId) {
    observation.requestId = result.reviewRequest.requestId;
  }
  if (id === "verifier:final-review" && result.scope?.reviewScope === "final") {
    const { headCommit, baseCommit, comparisonCommit } = result.scope;
    observation.finalReview = { headCommit, baseCommit, comparisonCommit };
  }
  return observation;
}
