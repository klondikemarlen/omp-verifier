import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readSemanticDiagnostics } from "#root/omp-plugin/semantic-diagnostics.js";
import { completeSemanticEvaluation, readSemanticEvaluation } from "#root/omp-plugin/semantic-evaluations.js";
import { runAutomaticVerificationForPaths } from "#root/omp-plugin/verifications.js";

const CHECK_ID = "publisher:heading-placement";
const SOURCE = "src/job.js";
const HEADING = "// Job policy";
const POLICY = "export const attempts = 3;";
const BEFORE = [
  "export const job = {};",
  "// Old policy",
  POLICY,
  "// Old scheduling",
  "export const delay = 1;",
  "",
].join("\n");
const AFTER = BEFORE.replace("// Old policy", HEADING).replace("// Old scheduling", "// Scheduling policy");
const HEADING_CITATION = { path: SOURCE, line: 2, quote: HEADING };
const POLICY_CITATION = { path: SOURCE, line: 3, quote: POLICY };
const SELECTOR = `present:${SOURCE}#L2`;
const OVERLAPPING_SELECTOR = `present:${SOURCE}#L4`;

async function createDelivery(t, { before = BEFORE, after = AFTER, maxSourceBytes } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-surrounding-renewal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageDirectory = join(root, "plugins", "node_modules");
  const provider = join(packageDirectory, "publisher");
  const standardPath = join(provider, "standard.md");
  await mkdir(provider, { recursive: true });
  await mkdir(join(root, "src"));
  await writeFile(
    join(provider, "package.json"),
    JSON.stringify({
      name: "publisher",
      version: "1.0.0",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: CHECK_ID,
            mode: "agentic",
            label: "Heading placement",
            description: "Check that headings label the declarations that follow them.",
            contract: "./contract.json",
            pathTriggers: ["src/*.js"],
          },
        ],
      },
    }),
  );
  await writeFile(standardPath, "Headings label the declarations that immediately follow them.\n");
  await writeFile(
    join(provider, "contract.json"),
    JSON.stringify({
      version: 1,
      standardId: CHECK_ID,
      source: "./standard.md",
      gold: "Headings accurately describe the declarations they introduce.",
      requiredContext: ["changed-code"],
      rubric: [{ id: "placement", question: "Does the heading describe the declaration immediately below it?" }],
    }),
  );

  const git = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", root, ...args], {
      encoding: "utf8",
    }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Surrounding renewal tests");
  git("config", "user.email", "surrounding-renewal@example.invalid");
  await writeFile(join(root, SOURCE), before);
  git("add", ".");
  git("commit", "--quiet", "-m", "record base files");
  const baseRef = git("rev-parse", "HEAD");
  const commitSource = async (content) => {
    await writeFile(join(root, SOURCE), content);
    git("add", "--", SOURCE);
    git("commit", "--quiet", "-m", "update headings");
  };
  await commitSource(after);

  const prepare = async () => {
    const results = await runAutomaticVerificationForPaths({
      cwd: root,
      packageDirectory,
      baseRef,
      reviewScope: "commit",
      maxSourceBytes,
      reuseExisting: true,
    });
    const result = results.find((entry) => entry.id === CHECK_ID);
    assert.ok(result, JSON.stringify(results));
    return result;
  };
  return { root, standardPath, commitSource, prepare };
}

function review({ root }, request, options) {
  return readSemanticEvaluation({ cwd: root, requestPath: request.path, ...options });
}

function assess({ root }, request, options) {
  return completeSemanticEvaluation({
    cwd: root,
    requestPath: request.path,
    assessment: {
      requestId: request.requestId,
      status: "BLOCKED",
      summary: "Heading placement cannot be assessed without its declaration.",
      rationale: "The changed heading alone does not show what it introduces.",
      ...options,
    },
  });
}

test("when new surrounding source is available for a completed BLOCKED review, renewal opens a new request and retains the historical result", async (t) => {
  // Arrange
  const fixture = await createDelivery(t);
  const { reviewRequest: original } = await fixture.prepare();
  assert.deepEqual(original.context.targetedContext, []);
  const priorResult = await assess(fixture, original);
  assert.equal(priorResult.status, "BLOCKED");
  assert.deepEqual(await review(fixture, original), priorResult);

  // Act
  const renewed = await review(fixture, original, { surroundingPaths: [SELECTOR] });

  // Assert
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  assert.deepEqual(renewed.evaluation, {
    mode: "agentic",
    requestId: original.requestId,
    supersededBy: renewed.reviewRequest.requestId,
  });
  assert.notEqual(renewed.reviewRequest.requestId, original.requestId);
  assert.equal((await fixture.prepare()).reviewRequest.requestId, renewed.reviewRequest.requestId);
  const staleAssessment = await assess(fixture, original);
  assert.equal(staleAssessment.status, "PENDING");
  assert.equal(staleAssessment.reviewRequest.requestId, renewed.reviewRequest.requestId);

  // Act
  const accepted = await assess(fixture, renewed.reviewRequest, {
    status: "PASS",
    summary: "The heading describes the job policy.",
    rationale: "The heading introduces the policy declaration for retry attempts.",
    citations: [HEADING_CITATION, POLICY_CITATION],
  });

  // Assert
  assert.equal(accepted.status, "PASS", accepted.evidence);
  assert.equal(accepted.citations[1].source, "supporting-hunk");
  const repeated = await fixture.prepare();
  assert.equal(repeated.status, "PASS");
  assert.deepEqual(repeated.evaluation, { ...accepted.evaluation, reused: true });

  const history = await review(fixture, original);
  assert.equal(history.status, "SUPERSEDED");
  assert.deepEqual(history.historicalResult, priorResult);
  assert.equal(history.evaluation.supersededBy, renewed.reviewRequest.requestId);
  const diagnostics = await readSemanticDiagnostics({ cwd: fixture.root, requestPath: renewed.reviewRequest.path });
  assert.equal(diagnostics.renewal.previousRequestId, original.requestId);
});

test("when an assessment is rejected, review can still enrich the pending request with surrounding evidence", async (t) => {
  // Arrange
  const fixture = await createDelivery(t);
  const { reviewRequest: original } = await fixture.prepare();
  const rejected = await assess(fixture, original, { status: "PASS", citations: [POLICY_CITATION] });
  assert.equal(rejected.status, "BLOCKED");
  assert.match(rejected.summary, /invalid/);
  assert.equal((await review(fixture, original)).status, "PENDING");

  // Act
  const renewed = await review(fixture, original, { surroundingPaths: [SELECTOR] });

  // Assert
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  const obsolete = await review(fixture, original);
  assert.equal(obsolete.reviewRequest.requestId, renewed.reviewRequest.requestId);
  assert.equal(obsolete.historicalResult, undefined);
});

for (const status of ["PASS", "FAIL"]) {
  test(`when a review has an accepted ${status} result, requesting surrounding evidence does not reopen it`, async (t) => {
    // Arrange
    const fixture = await createDelivery(t);
    const { reviewRequest: original } = await fixture.prepare();
    const findings = status === "FAIL" ? [{ path: SOURCE, line: 2, summary: "Name the retry policy explicitly." }] : [];
    const completed = await assess(fixture, original, {
      status,
      summary: "Heading placement was assessed.",
      rationale: "The edited heading is the only finding target.",
      citations: [HEADING_CITATION],
      findings,
    });
    assert.equal(completed.status, status, completed.evidence);

    // Act and Assert
    assert.deepEqual(await review(fixture, original, { surroundingPaths: [SELECTOR] }), completed);
    const repeated = await fixture.prepare();
    assert.equal(repeated.status, status);
    assert.deepEqual(repeated.evaluation, { ...completed.evaluation, reused: true });
  });
}

test("when a delivery advances to a new head, stale and superseded requests cannot apply surrounding selectors", async (t) => {
  // Arrange
  const fixture = await createDelivery(t);
  const { reviewRequest: original } = await fixture.prepare();
  await assess(fixture, original);
  const firstRenewal = await review(fixture, original, { surroundingPaths: [SELECTOR] });
  assert.equal(firstRenewal.status, "PENDING", firstRenewal.evidence);
  const current = firstRenewal.reviewRequest;
  await assess(fixture, current);
  await fixture.commitSource(AFTER.replace(HEADING, "// Current job policy"));

  // Act
  const stale = await review(fixture, current, { surroundingPaths: [SELECTOR] });

  // Assert
  assert.equal(stale.status, "BLOCKED");
  assert.match(stale.evidence, /pinned revisions/);
  assert.equal(
    (await readSemanticDiagnostics({ cwd: fixture.root, requestPath: current.path })).currentId,
    current.requestId,
  );

  // Act
  const fresh = await fixture.prepare();

  // Assert
  assert.equal(fresh.status, "PENDING", fresh.evidence);
  assert.notEqual(fresh.reviewRequest.requestId, current.requestId);
  assert.deepEqual(fresh.reviewRequest.context.targetedContext, []);
  const obsolete = await review(fixture, current, { surroundingPaths: [SELECTOR] });
  assert.equal(obsolete.status, "SUPERSEDED");
  assert.equal((await fixture.prepare()).reviewRequest.requestId, fresh.reviewRequest.requestId);
});

test("when surrounding selectors are malformed or cannot add evidence, review leaves the completed result unchanged", async (t) => {
  // Arrange
  const adjacent = `// ${"x".repeat(20_000)}`;
  const fixture = await createDelivery(t, {
    before: `// Old policy\n${adjacent}\n`,
    after: `${HEADING}\n${adjacent}\n`,
    maxSourceBytes: 16_000,
  });
  const { reviewRequest: original } = await fixture.prepare();
  const priorResult = await assess(fixture, original);

  for (const selector of [SOURCE, `present:${SOURCE}#L2`, `present:${SOURCE}#L1`]) {
    // Act
    const attempt = await review(fixture, original, { surroundingPaths: [selector] });

    // Assert
    assert.equal(attempt.status, "BLOCKED", selector);
    assert.equal(attempt.reviewRequest, undefined);
    assert.notEqual(attempt.summary, priorResult.summary);
    assert.deepEqual(await review(fixture, original), priorResult);
  }
});

test("when repeated or overlapping selectors add no surrounding lines, review does not renew the request", async (t) => {
  // Arrange
  const fixture = await createDelivery(t);
  const { reviewRequest: original } = await fixture.prepare();
  const renewed = await review(fixture, original, { surroundingPaths: [SELECTOR] });
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  const request = renewed.reviewRequest;
  const priorResult = await assess(fixture, request);

  // Act and Assert
  assert.deepEqual(await review(fixture, request, { surroundingPaths: [SELECTOR] }), priorResult);

  // Act
  const overlapping = await review(fixture, request, { surroundingPaths: [OVERLAPPING_SELECTOR] });

  // Assert
  assert.equal(overlapping.status, "BLOCKED");
  assert.match(overlapping.evidence, /No new surrounding source lines/);
  assert.deepEqual(await review(fixture, request), priorResult);
});

test("when a review continues and source is reconciled at the same revision, the request retains its surrounding evidence", async (t) => {
  // Arrange
  const fixture = await createDelivery(t);
  const { reviewRequest: original } = await fixture.prepare();
  const renewed = await review(fixture, original, { surroundingPaths: [SELECTOR] });
  assert.equal(renewed.status, "PENDING", renewed.evidence);

  // Act
  const continued = await review(fixture, renewed.reviewRequest, { continuation: true });

  // Assert
  assert.equal(continued.status, "PENDING", continued.evidence);

  // Act
  const resumed = await review(fixture, continued.reviewRequest, { resume: true });

  // Assert
  assert.equal(resumed.reviewRequest.requestId, continued.reviewRequest.requestId);
  assert.equal(resumed.reviewRequest.context.targetedContext[0].selector, SELECTOR);

  // Arrange
  await writeFile(fixture.standardPath, "Section headings must describe the first declaration in that section.\n");

  // Act
  const reconciled = await review(fixture, continued.reviewRequest);

  // Assert
  assert.equal(reconciled.status, "PENDING", reconciled.evidence);
  assert.notEqual(reconciled.reviewRequest.requestId, continued.reviewRequest.requestId);
  assert.equal(reconciled.reviewRequest.context.targetedContext[0].selector, SELECTOR);
});
