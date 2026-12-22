import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { createWaitObservationReader } from "#root/omp-plugin/review-wait-observations.js";
import { saveTimingAssessment } from "#root/omp-plugin/timing-history.js";

const CHECK_ID = "publisher:review";
const INITIAL = "00000000-0000-4000-8000-000000000001";
const RENEWED = "00000000-0000-4000-8000-000000000002";
const LATER = "00000000-0000-4000-8000-000000000003";
const OTHER_GENERATION_REQUEST = "00000000-0000-4000-8000-000000000004";
const OLD_GENERATION = "10000000-0000-4000-8000-000000000001";
const NEW_GENERATION = "10000000-0000-4000-8000-000000000002";
const HEAD = "a".repeat(40);
const LATER_HEAD = "b".repeat(40);
const BASE = "c".repeat(40);
const TARGET = { url: "https://github.com/owner/project/pull/42", targetBranch: "main" };

function hash(contents) {
  return createHash("sha256").update(contents).digest("hex");
}

async function privateRecord(path, record) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const contents = JSON.stringify(record);
  await writeFile(path, contents, { mode: 0o600 });
  return hash(contents);
}

async function waitFixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omp-verifier-wait-observations-")));
  const cwd = join(root, "checkout");
  const agentDirectory = join(root, "agent");
  const runtimeRoot = join(agentDirectory, "verifier", "runtime");
  const previousRuntime = process.env.OMP_VERIFIER_RUNTIME_ROOT;
  const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
  process.env.OMP_VERIFIER_RUNTIME_ROOT = runtimeRoot;
  process.env.PI_CODING_AGENT_DIR = agentDirectory;
  t.after(async () => {
    if (previousRuntime === undefined) delete process.env.OMP_VERIFIER_RUNTIME_ROOT;
    else process.env.OMP_VERIFIER_RUNTIME_ROOT = previousRuntime;
    if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(cwd);

  function cache(generation) {
    const namespace = join(runtimeRoot, "reviews", generation, hash(cwd));
    const statePath = join(namespace, "states", `${hash(CHECK_ID)}.json`);
    const checkKey = Buffer.from(CHECK_ID).toString("base64url");
    function requestPath(requestId, section = "requests") {
      return join(namespace, section, `${checkKey}.${requestId}.json`);
    }

    async function capture(
      requestId,
      {
        headCommit = HEAD,
        target = TARGET,
        reason = "initial",
        previousRequestId,
        createdAt = 100,
        current = false,
        finalResult,
        completedAt,
        predecessors,
      } = {},
    ) {
      const diagnostics = { renewalReason: reason, previousRequestId, createdAt, captureMs: 55.5 };
      const requestHash = await privateRecord(requestPath(requestId), {
        payload: {
          requestId,
          generation: { id: generation },
          check: { id: CHECK_ID },
          scope: {
            repositoryRoot: cwd,
            automatic: {
              delivery: { headCommit, baseCommit: BASE, comparisonCommit: BASE, reviewScope: "commit" },
              tipReviewTarget: target,
            },
          },
          context: { changedCode: [{ text: "SOURCE MUST NOT LEAK" }] },
        },
        diagnostics,
      });
      if (current) {
        await privateRecord(statePath, {
          requestId,
          requestHash,
          consumed: Boolean(finalResult),
          finalResult,
          diagnostics: { ...diagnostics, lastOperationAt: createdAt + 10, completedAt },
          reviewHistory: predecessors && { predecessors },
        });
      }
    }

    return { requestPath, capture };
  }

  return { cwd, runtimeRoot, cache };
}

function result(requestId, status) {
  return { id: CHECK_ID, status, evaluation: { requestId }, summary: "ASSESSMENT MUST NOT LEAK" };
}

test("when a renewal precedes a new head, only the new head receives its verdict", async (t) => {
  // Arrange
  const { cwd, cache } = await waitFixture(t);
  const old = cache(OLD_GENERATION);
  await old.capture(INITIAL);
  await old.capture(RENEWED, { reason: "supporting-range-evidence", previousRequestId: INITIAL, createdAt: 300 });
  await old.capture(LATER, {
    headCommit: LATER_HEAD,
    target: null,
    reason: "delivery-scope-changed",
    previousRequestId: RENEWED,
    createdAt: 500,
    current: true,
    completedAt: 700,
    finalResult: result(LATER, "PASS"),
  });
  await privateRecord(old.requestPath(INITIAL, "history"), {
    result: result(INITIAL, "BLOCKED"),
    supersededBy: RENEWED,
  });
  await saveTimingAssessment({ requestId: INITIAL, status: "BLOCKED", completedAt: 200 });
  await cache(NEW_GENERATION).capture(OTHER_GENERATION_REQUEST, { target: null, current: true });

  // Act
  const read = await createWaitObservationReader(cwd);
  const observations = await read({ generation: OLD_GENERATION, checkId: CHECK_ID, requestId: INITIAL });

  // Assert
  assert.deepEqual(observations, [
    {
      requestId: INITIAL,
      previousRequestId: null,
      reason: "initial",
      generation: OLD_GENERATION,
      headCommit: HEAD,
      baseCommit: BASE,
      comparisonCommit: BASE,
      reviewScope: "commit",
      target: TARGET,
      createdAt: 100,
      captureMs: 55.5,
      lastOperationAt: null,
      completedAt: 200,
      status: "BLOCKED",
    },
    {
      requestId: RENEWED,
      previousRequestId: INITIAL,
      reason: "supporting-range-evidence",
      generation: OLD_GENERATION,
      headCommit: HEAD,
      baseCommit: BASE,
      comparisonCommit: BASE,
      reviewScope: "commit",
      target: TARGET,
      createdAt: 300,
      captureMs: 55.5,
      lastOperationAt: null,
      completedAt: null,
      status: null,
    },
    {
      requestId: LATER,
      previousRequestId: RENEWED,
      reason: "delivery-scope-changed",
      generation: OLD_GENERATION,
      headCommit: LATER_HEAD,
      baseCommit: BASE,
      comparisonCommit: BASE,
      reviewScope: "commit",
      target: null,
      createdAt: 500,
      captureMs: 55.5,
      lastOperationAt: 510,
      completedAt: 700,
      status: "PASS",
    },
  ]);
  const fromRenewal = await read({ generation: OLD_GENERATION, checkId: CHECK_ID, requestId: RENEWED });
  assert.deepEqual(
    fromRenewal.map(({ requestId }) => requestId),
    [RENEWED, INITIAL, LATER],
  );
  assert.deepEqual(await read({ generation: NEW_GENERATION, checkId: CHECK_ID, requestId: INITIAL }), []);
});

test("when the request file is gone, its snapshot excludes the fresh preparation", async (t) => {
  // Arrange
  const { cwd, cache } = await waitFixture(t);
  const old = cache(OLD_GENERATION);
  await old.capture(INITIAL, {
    current: true,
    reason: "fresh-preparation",
    previousRequestId: RENEWED,
    predecessors: [
      {
        requestId: RENEWED,
        previousRequestId: null,
        reason: "initial",
        runtimeGenerationId: OLD_GENERATION,
        scope: { headCommit: HEAD, baseCommit: BASE, reviewScope: "commit" },
        timing: { captureMs: 63, wallAgeMs: 90_000 },
      },
    ],
  });
  await saveTimingAssessment({ requestId: RENEWED, status: "FAIL", completedAt: 250 });

  // Act
  const read = await createWaitObservationReader(cwd);
  const [historical, ...other] = await read({ generation: OLD_GENERATION, checkId: CHECK_ID, requestId: RENEWED });

  // Assert
  assert.deepEqual(other, []);
  assert.deepEqual(historical, {
    requestId: RENEWED,
    previousRequestId: null,
    reason: "initial",
    generation: OLD_GENERATION,
    headCommit: HEAD,
    baseCommit: BASE,
    comparisonCommit: null,
    reviewScope: "commit",
    target: undefined,
    createdAt: null,
    captureMs: 63,
    lastOperationAt: null,
    completedAt: 250,
    status: "FAIL",
  });
});

test("when a request is unknown or redirected, the reader returns no unrelated state", async (t) => {
  // Arrange
  const { cwd, cache, runtimeRoot } = await waitFixture(t);
  const old = cache(OLD_GENERATION);
  await old.capture(LATER, { headCommit: LATER_HEAD, current: true });
  await symlink(old.requestPath(LATER), old.requestPath(INITIAL));

  // Act
  const read = await createWaitObservationReader(cwd);

  // Assert
  assert.deepEqual(await read({ generation: OLD_GENERATION, checkId: CHECK_ID, requestId: INITIAL }), []);
  assert.deepEqual(await read({ generation: NEW_GENERATION, checkId: CHECK_ID, requestId: LATER }), []);
  assert.deepEqual(await read({ generation: "../../outside", checkId: CHECK_ID, requestId: LATER }), []);
  await assert.rejects(lstat(join(runtimeRoot, "reviews", NEW_GENERATION)), { code: "ENOENT" });

  const otherCheckout = join(dirname(cwd), "other-checkout");
  await mkdir(otherCheckout);
  const readOtherCheckout = await createWaitObservationReader(otherCheckout);
  assert.deepEqual(await readOtherCheckout({ generation: OLD_GENERATION, checkId: CHECK_ID, requestId: LATER }), []);
});
