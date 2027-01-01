import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { tryClaimRequestLease } from "#root/omp-plugin/file-lease.js";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import { persistRequest, readCurrentState, writeCurrentState } from "#root/omp-plugin/semantic-request-store.js";
import { retainReviewPredecessor } from "#root/omp-plugin/semantic-review-diagnostics.js";
import { saveTimingAssessment, saveTimingRun } from "#root/omp-plugin/timing-history.js";

import { explainReviewWait, formatReviewWait } from "#root/omp-plugin/review-wait-report.js";

const HEAD = "a".repeat(40);
const LATER_HEAD = "b".repeat(40);
const BASE = "c".repeat(40);
const CHECK = "publisher:boundary";
const TARGET = { url: "https://github.com/example/project/pull/3", targetBranch: "main" };

async function waitFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-wait-report-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  await mkdir(checkout);
  const cwd = await realpath(checkout);
  const agentDirectory = join(root, "agent");
  const runtimeRoot = runtimePaths(agentDirectory).root;
  for (const [name, value] of Object.entries({
    PI_CODING_AGENT_DIR: agentDirectory,
    OMP_VERIFIER_RUNTIME_ROOT: runtimeRoot,
  })) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
    });
  }
  const workspaceKey = createHash("sha256").update(cwd).digest("hex");

  async function generation() {
    const id = randomUUID();
    const cacheDirectory = join(runtimeRoot, "reviews", id, workspaceKey);
    await mkdir(join(cacheDirectory, "requests"), { recursive: true, mode: 0o700 });
    await mkdir(join(cacheDirectory, "states"), { mode: 0o700 });

    async function prepare({
      checkId = CHECK,
      headCommit = HEAD,
      reviewScope = "commit",
      target = TARGET,
      previous,
      reason = "initial",
      createdAt = 1100,
      captureMs = 42,
      lastOperationAt,
      completedAt,
      status,
    } = {}) {
      const requestId = randomUUID();
      const stored = {
        payload: {
          version: 1,
          check: { id: checkId },
          requestId,
          generation: { id },
          scope: {
            repositoryRoot: cwd,
            automatic: {
              delivery: { headCommit, baseCommit: BASE, comparisonCommit: BASE, reviewScope },
              ...(target && { tipReviewTarget: { ...target, headCommit, baseCommit: BASE } }),
            },
          },
          context: { privateSource: "not report data" },
        },
        diagnostics: { createdAt, captureMs, renewalReason: reason, previousRequestId: previous?.requestId },
      };
      let reviewHistory;
      if (previous) {
        reviewHistory = retainReviewPredecessor({
          payload: previous.stored.payload,
          state: await readCurrentState(cacheDirectory, checkId),
          activeView: { count: 1, totalBytes: 50 },
          renewedAt: createdAt,
        });
      }
      const requestPath = await persistRequest(cacheDirectory, checkId, stored, { reviewHistory });
      if (lastOperationAt !== undefined || completedAt !== undefined) {
        const state = await readCurrentState(cacheDirectory, checkId);
        state.diagnostics.lastOperationAt = lastOperationAt;
        state.diagnostics.completedAt = completedAt;
        if (status) {
          state.consumed = true;
          state.finalResult = { id: checkId, status, evaluation: { requestId } };
        }
        await writeCurrentState(cacheDirectory, checkId, state);
      }
      return { requestId, requestPath, checkId, stored };
    }

    async function run(startedAt, coordinatorMs, ...requests) {
      const runId = randomUUID();
      await saveTimingRun(cwd, {
        id: runId,
        command: "automatic",
        startedAt,
        coordinatorMs,
        generation: id,
        checks: requests.map(({ checkId, requestId }) => ({
          id: checkId,
          requestId,
          status: "PENDING",
          durationMs: null,
        })),
      });
      return runId;
    }

    return { id, prepare, run, cacheDirectory };
  }

  return { cwd, agentDirectory, generation };
}

test("when one invocation runs independent checks, the report counts it once", async (t) => {
  // Arrange
  const { cwd, generation } = await waitFixture(t);
  const runtime = await generation();
  const boundary = await runtime.prepare({ lastOperationAt: 5020 });
  const readability = await runtime.prepare({ checkId: "publisher:readability", captureMs: 63, lastOperationAt: 5300 });
  const runId = await runtime.run(1000, 2352, boundary, readability);

  // Act
  const report = await explainReviewWait(cwd, HEAD);
  const text = formatReviewWait(report);

  // Assert
  assert.deepEqual(
    report.runs.map((run) => [run.id, run.coordinatorMs]),
    [[runId, 2352]],
  );
  assert.deepEqual(
    report.checks.map(({ checkId, requests }) => [
      checkId,
      ...requests.map((request) => [
        request.requestId,
        request.relationship,
        request.captureMs,
        request.lastOperationAt,
        request.elapsedToAssessmentMs,
      ]),
    ]),
    [
      [CHECK, [boundary.requestId, "initial", 42, 5020, null]],
      ["publisher:readability", [readability.requestId, "initial", 63, 5300, null]],
    ],
  );
  assert.match(text, /coordinator 2\.352 s/);
  assert.match(text, /last recorded operation 1970-01-01T00:00:05\.300Z; recorded status PENDING/);
  assert.match(text, /No active reviewer confirmed/);
  assert.doesNotMatch(text, /renewed from|same handle reused/);
});

test("when a review ends in an execution error, the wait report keeps its terminal timing", async (t) => {
  // Arrange
  const { cwd, generation } = await waitFixture(t);
  const runtime = await generation();
  const request = await runtime.prepare({ status: "ERROR", createdAt: 1100, completedAt: 2500 });
  await runtime.run(1000, 100, request);
  await saveTimingAssessment({ requestId: request.requestId, status: "ERROR", completedAt: 2500 });

  // Act
  const report = await explainReviewWait(cwd, HEAD);
  const text = formatReviewWait(report);

  // Assert
  const [observed] = report.checks[0].requests;
  assert.equal(observed.requestId, request.requestId);
  assert.equal(observed.status, "ERROR");
  assert.equal(observed.pickup, null);
  assert.equal(observed.elapsedToAssessmentMs, 1400);
  assert.match(text, /recorded status ERROR/);
});

test(
  "when a reviewer holds a renewed request, a blocked check does not imply parent completion",
  {
    skip: process.platform !== "linux",
  },
  async (t) => {
    // Arrange
    const { cwd, generation } = await waitFixture(t);
    const runtime = await generation();
    const blocked = await runtime.prepare({ checkId: "publisher:fixture", status: "BLOCKED", completedAt: 2500 });
    const initial = await runtime.prepare();
    const runId = await runtime.run(1000, 374, blocked, initial);
    const successor = await runtime.prepare({
      previous: initial,
      reason: "supporting-range-evidence",
      createdAt: 3000,
    });
    const lease = await tryClaimRequestLease(initial.requestPath);
    t.after(() => lease.close());
    const state = await readCurrentState(runtime.cacheDirectory, CHECK);
    state.oneShotAssessment = { ownerPid: process.pid, leaseFd: lease.fd, leaseRequestId: initial.requestId };
    await writeCurrentState(runtime.cacheDirectory, CHECK, state);

    // Act
    const live = await explainReviewWait(cwd, runId);
    await lease.close();
    const released = await explainReviewWait(cwd, runId);

    // Assert
    assert.deepEqual(live.activity.running, [{ checkId: CHECK, requestId: successor.requestId }]);
    assert.match(formatReviewWait(live), /Latest recorded assessment: BLOCKED publisher:fixture/);
    assert.deepEqual(released.activity.running, []);
    assert.match(formatReviewWait(released), /Parent job: unknown/);
    assert.deepEqual(await readCurrentState(runtime.cacheDirectory, CHECK), state);
  },
);

test("when a run includes renewals and separate preparations, the report keeps their clocks distinct", async (t) => {
  // Arrange
  const { cwd, generation } = await waitFixture(t);
  const original = await generation();
  const initial = await original.prepare();
  const initialRun = await original.run(1000, 2606, initial);
  const repeatedRun = await original.run(4000, 2164, initial);
  const renewed = await original.prepare({
    previous: initial,
    reason: "evidence-or-provider-changed",
    createdAt: 7000,
    captureMs: 53,
    completedAt: 145100,
    lastOperationAt: 145100,
    status: "PASS",
  });
  const replacement = await generation();
  const separate = await replacement.prepare({ target: null, createdAt: 160100, captureMs: 61 });
  const later = await replacement.prepare({ checkId: "publisher:other", completedAt: 165000, status: "FAIL" });
  const laterRun = await replacement.run(161000, 500, later);
  const separateRun = await replacement.run(160000, 2471, separate);

  // Act
  const report = await explainReviewWait(cwd, initialRun);
  const check = report.checks.find(({ checkId }) => checkId === CHECK);

  // Assert
  assert.equal(report.activity.latestAssessment.requestId, renewed.requestId);
  assert.deepEqual(
    report.runs.map((run) => [run.id, run.coordinatorMs]),
    [
      [laterRun, 500],
      [separateRun, 2471],
      [repeatedRun, 2164],
      [initialRun, 2606],
    ],
  );
  assert.deepEqual(
    check.invocations.map((invocation) => [invocation.runId, invocation.requestId, invocation.repeated]),
    [
      [separateRun, separate.requestId, false],
      [repeatedRun, initial.requestId, true],
      [initialRun, initial.requestId, false],
    ],
  );
  assert.deepEqual(
    check.requests.map((request) => [
      request.requestId,
      request.previousRequestId,
      request.reason,
      request.generation,
      request.target,
      request.status,
      request.captureMs,
      request.completedAt,
      request.elapsedToAssessmentMs,
    ]),
    [
      [separate.requestId, null, "initial", replacement.id, null, "PENDING", 61, null, null],
      [initial.requestId, null, "initial", original.id, TARGET, null, 42, null, null],
      [
        renewed.requestId,
        initial.requestId,
        "evidence-or-provider-changed",
        original.id,
        TARGET,
        "PASS",
        53,
        145100,
        144000,
      ],
    ],
  );
  assert.deepEqual(check.boundaries, []);
  assert.doesNotMatch(JSON.stringify(report), /privateSource|not report data/);
});

test("when a verdict belongs to a later head, the report excludes it from the original invocation", async (t) => {
  // Arrange
  const { cwd, generation } = await waitFixture(t);
  const runtime = await generation();
  const initial = await runtime.prepare();
  const initialRun = await runtime.run(1000, 2300, initial);
  const later = await runtime.prepare({
    previous: initial,
    reason: "delivery-scope-changed",
    headCommit: LATER_HEAD,
    createdAt: 7000,
    captureMs: 99,
    completedAt: 7100,
    lastOperationAt: 7100,
    status: "FAIL",
  });
  const laterRun = await runtime.run(6900, 2130, later);

  // Act
  const historical = await explainReviewWait(cwd, HEAD);
  const newer = await explainReviewWait(cwd, LATER_HEAD);

  // Assert
  assert.deepEqual(
    historical.runs.map((run) => run.id),
    [initialRun],
  );
  const [historicalCheck] = historical.checks;
  assert.deepEqual(
    historicalCheck.requests.map((request) => [request.requestId, request.status, request.elapsedToAssessmentMs]),
    [[initial.requestId, null, null]],
  );
  const [boundary] = historicalCheck.boundaries;
  assert.deepEqual(
    [boundary.from.requestId, boundary.to.requestId, boundary.to.headCommit, boundary.reason, boundary.changes],
    [initial.requestId, later.requestId, LATER_HEAD, "delivery-scope-changed", ["headCommit"]],
  );
  assert.deepEqual(Object.keys(boundary.to).sort(), [
    "baseCommit",
    "comparisonCommit",
    "generation",
    "headCommit",
    "requestId",
    "reviewScope",
    "target",
  ]);
  assert.doesNotMatch(formatReviewWait(historical), /FAIL|99 ms/);
  assert.deepEqual(
    newer.runs.map((run) => run.id),
    [laterRun],
  );
  assert.deepEqual(
    newer.checks[0].requests.map((request) => [request.requestId, request.status, request.elapsedToAssessmentMs]),
    [[later.requestId, "FAIL", 100]],
  );
});

test("when the target changes without a revision change, attribution stops", async (t) => {
  // Arrange
  const { cwd, generation } = await waitFixture(t);
  const runtime = await generation();
  const initial = await runtime.prepare();
  const runId = await runtime.run(1000, 2180, initial);
  const renewed = await runtime.prepare({
    previous: initial,
    reason: "evidence-scope-provider-or-policy-changed",
    target: null,
    createdAt: 5000,
    captureMs: 77,
    completedAt: 5500,
    status: "BLOCKED",
  });

  // Act
  const report = await explainReviewWait(cwd, runId);
  const [check] = report.checks;

  // Assert
  assert.deepEqual(
    check.requests.map((request) => [request.requestId, request.status, request.elapsedToAssessmentMs]),
    [[initial.requestId, null, null]],
  );
  const [boundary] = check.boundaries;
  assert.deepEqual(
    [boundary.from.target, boundary.to.target, boundary.to.requestId, boundary.changes],
    [TARGET, null, renewed.requestId, ["target"]],
  );
  const text = formatReviewWait(report);
  assert.match(text, /target unconfirmed/);
  assert.doesNotMatch(text, /BLOCKED|77 ms/);
});

test("when a renewal lacks target identity, the report shows the link but not the successor's assessment", async (t) => {
  // Arrange
  const { cwd, generation } = await waitFixture(t);
  const runtime = await generation();
  const initial = await runtime.prepare();
  await runtime.run(1000, 2000, initial);
  const renewed = await runtime.prepare({
    previous: initial,
    reason: "evidence-or-provider-changed",
    createdAt: 5000,
    completedAt: 5500,
    status: "PASS",
  });
  await rm(initial.requestPath);

  // Act
  const report = await explainReviewWait(cwd, HEAD);
  const [check] = report.checks;

  // Assert
  assert.deepEqual(
    check.requests.map((request) => [request.requestId, request.elapsedToAssessmentMs]),
    [[initial.requestId, null]],
  );
  const [boundary] = check.boundaries;
  assert.equal(boundary.from.target, undefined);
  assert.equal(boundary.to.requestId, renewed.requestId);
  assert.equal(boundary.reason, "evidence-or-provider-changed");
  assert.deepEqual(boundary.changes, ["identity-unknown"]);
  assert.doesNotMatch(formatReviewWait(report), /recorded status PASS/);
});

test("when final and tip reviews share a revision, the report times them separately", async (t) => {
  // Arrange
  const { cwd, generation } = await waitFixture(t);
  const runtime = await generation();
  const tip = await runtime.prepare();
  await runtime.run(1000, 2000, tip);
  const final = await runtime.prepare({
    previous: tip,
    reason: "delivery-scope-changed",
    reviewScope: "final",
    createdAt: 5000,
    completedAt: 5520,
    status: "PASS",
  });
  await runtime.run(4900, 2100, final);

  // Act
  const report = await explainReviewWait(cwd, HEAD);
  const [check] = report.checks;

  // Assert
  assert.deepEqual(
    check.requests.map((request) => [
      request.requestId,
      request.reviewScope,
      request.status,
      request.elapsedToAssessmentMs,
    ]),
    [
      [final.requestId, "final", "PASS", 520],
      [tip.requestId, "commit", null, null],
    ],
  );
  const [boundary] = check.boundaries;
  assert.deepEqual(
    [boundary.from.requestId, boundary.to.requestId, boundary.changes],
    [tip.requestId, final.requestId, ["reviewScope"]],
  );
});

test("when the original request is missing, the run does not adopt an unrelated handle", async (t) => {
  // Arrange
  const { cwd, generation } = await waitFixture(t);
  const runtime = await generation();
  const missingRequestId = randomUUID();
  const runId = await runtime.run(1000, 2000, { checkId: CHECK, requestId: missingRequestId });
  const current = await runtime.prepare({ createdAt: 5000, lastOperationAt: 5500 });
  await runtime.run(4900, 2200, current);

  // Act
  const report = await explainReviewWait(cwd, runId);
  const text = formatReviewWait(report);

  // Assert
  assert.deepEqual(
    report.runs.map((run) => run.id),
    [runId],
  );
  assert.deepEqual(
    report.checks[0].requests.map((request) => [
      request.requestId,
      request.headCommit,
      request.status,
      request.lastOperationAt,
      request.elapsedToAssessmentMs,
    ]),
    [[missingRequestId, null, null, null, null]],
  );
  assert.match(text, /last recorded operation unknown; recorded status unknown/);
  assert.ok(!text.includes(current.requestId));
});

test("when another head has a malformed assessment, the requested wait still reports its recorded completion", async (t) => {
  // Arrange
  const { cwd, agentDirectory, generation } = await waitFixture(t);
  const selectedRuntime = await generation();
  const selected = await selectedRuntime.prepare({
    createdAt: 1200,
  });
  const selectedRunId = await selectedRuntime.run(1000, 2000, selected);
  await saveTimingAssessment({
    requestId: selected.requestId,
    status: "PASS",
    completedAt: 4000,
  });

  const unrelatedRuntime = await generation();
  const unrelated = await unrelatedRuntime.prepare({
    headCommit: LATER_HEAD,
    createdAt: 5200,
  });
  await unrelatedRuntime.run(5000, 1500, unrelated);
  const markerPath = join(
    agentDirectory,
    "verifier",
    "timings",
    "assessments",
    `0000000000007000-${unrelated.requestId}.json`,
  );
  await writeFile(markerPath, "{", {
    mode: 0o600,
  });

  // Act
  const report = await explainReviewWait(cwd, HEAD);

  // Assert
  assert.deepEqual(
    report.runs.map((run) => run.id),
    [selectedRunId],
  );
  assert.deepEqual(
    report.checks[0].requests.map((request) => [
      request.requestId,
      request.status,
      request.completedAt,
      request.elapsedToAssessmentMs,
    ]),
    [[selected.requestId, "PASS", 4000, 2800]],
  );
});

test("when an exact selector is missing, the report explains retention and rejects abbreviated selectors", async (t) => {
  // Arrange
  const { cwd } = await waitFixture(t);

  // Act
  const report = await explainReviewWait(cwd, HEAD);

  // Assert
  assert.deepEqual(report, { selector: HEAD, matchedBy: "head", runs: [], checks: [] });
  assert.match(formatReviewWait(report), /No matching run in retained timing history/);
  await assert.rejects(explainReviewWait(cwd, HEAD.slice(0, 12)), /exact timing run ID or full commit SHA/);
  await assert.rejects(explainReviewWait(cwd, "HEAD"), /exact timing run ID or full commit SHA/);
});
