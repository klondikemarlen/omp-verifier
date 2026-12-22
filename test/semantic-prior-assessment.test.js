import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";

import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { discoverVerificationChecks } from "#root/omp-plugin/verification-catalog.js";

const PROVIDER = "marlens-skills-rules-and-tools";
const VERSION = "1.0.0";
const CHECK_ID = "marlens-rules:test-assertion-focus";
const TEST_PATH = "check.test.js";
const CITED_LINE = "assert.equal(calculateTotal(order), 30);";
const PRIOR_TARGET = { url: "https://github.com/example/shop/pull/1", targetBranch: "main" };
const cache = await mkdtemp(join(tmpdir(), "omp-verifier-prior-assessment-cache-"));
after(() => rm(cache, { recursive: true, force: true }));
const originalEnvironment = {
  OMP_VERIFIER_GENERATION: process.env.OMP_VERIFIER_GENERATION,
  OMP_VERIFIER_SEMANTIC_CACHE: process.env.OMP_VERIFIER_SEMANTIC_CACHE,
};
process.env.OMP_VERIFIER_GENERATION = JSON.stringify({
  id: randomUUID(),
  digest: "a".repeat(64),
  packages: [{ package: PROVIDER, version: VERSION }],
});
process.env.OMP_VERIFIER_SEMANTIC_CACHE = cache;
const { completeSemanticEvaluation, prepareSemanticEvaluation, readSemanticEvaluation } =
  await import("#root/omp-plugin/semantic-evaluations.js");
for (const name of ["OMP_VERIFIER_GENERATION", "OMP_VERIFIER_SEMANTIC_CACHE"]) {
  if (originalEnvironment[name] === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = originalEnvironment[name];
  }
}

async function priorAssessmentFixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), "omp-verifier-prior-assessment-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const root = join(workspace, "project");
  const packageDirectory = join(workspace, "plugins");
  const packagePath = join(packageDirectory, PROVIDER);
  await mkdir(root);
  await mkdir(packagePath, { recursive: true });
  await writeFile(
    join(packagePath, "package.json"),
    JSON.stringify({
      name: PROVIDER,
      version: VERSION,
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: CHECK_ID,
            label: "Assertion focus",
            description: "Assess test assertions.",
            mode: "agentic",
            contract: "./contract.json",
            pathTriggers: [TEST_PATH],
          },
        ],
      },
    }),
  );
  await writeFile(
    join(packagePath, "contract.json"),
    JSON.stringify({
      version: 1,
      standardId: CHECK_ID,
      source: "./standard.md",
      gold: "Assert the observed result.",
      requiredContext: ["changed-code"],
      rubric: [{ id: "result", question: "Does the test assert the result?" }],
    }),
  );
  await writeFile(
    join(packagePath, "standard.md"),
    "# Assertion focus\n\nAssert the result that the caller observes.\n",
  );
  const { checks } = await discoverVerificationChecks({ packageDirectory });
  const check = checks.find((candidate) => candidate.id === CHECK_ID);
  const git = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Prior assessment tests");
  git("config", "user.email", "prior-assessment@example.invalid");
  await writeFile(join(root, "AGENTS.md"), "Observe behavior at the boundary.\n");
  await writeFile(join(root, "CHANGELOG.md"), "# Changelog\n");
  await writeFile(join(root, "calculator.js"), "export const tax = 0;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "record base");
  const baseRef = git("rev-parse", "HEAD");

  await writeFile(join(root, TEST_PATH), `${CITED_LINE}\n`);
  await writeFile(join(root, "calculator.js"), "export const tax = 5;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "cover the order total");

  async function prepare(contextPaths) {
    const delivery = await captureDeliveryScope({ repositoryRoot: root, baseRef, reviewScope: "final" });
    return prepareSemanticEvaluation({
      cwd: root,
      check,
      changedPaths: [TEST_PATH],
      contextPaths,
      automaticScope: { packageDirectory, delivery, priorEvidenceTarget: PRIOR_TARGET },
    });
  }

  async function accept({ reviewRequest }) {
    return completeSemanticEvaluation({
      cwd: root,
      requestPath: reviewRequest.path,
      assessment: {
        requestId: reviewRequest.requestId,
        status: "PASS",
        summary: "Checks the observed total",
        rationale: "The assertion checks the calculated total.",
        citations: [{ path: TEST_PATH, line: 1, quote: CITED_LINE }],
      },
    });
  }

  async function changelogFixup(note, otherFiles = {}) {
    await writeFile(join(root, "CHANGELOG.md"), `# Changelog\n\n${note}\n`);

    for (const [path, content] of Object.entries(otherFiles)) {
      await writeFile(join(root, path), content);
    }

    git("add", "--", "CHANGELOG.md", ...Object.keys(otherFiles));
    git("commit", "--quiet", "-m", "update the changelog");
  }

  return { root, prepare, accept, changelogFixup };
}

for (const forged of [{ line: 2 }, { quote: "assert.ok(order);" }]) {
  test(`when an accepted citation's ${Object.keys(forged)[0]} is changed, review does not reuse the prior assessment`, async (t) => {
    // Arrange
    const fixture = await priorAssessmentFixture(t);
    const previous = await fixture.prepare();
    const accepted = await fixture.accept(previous);
    assert.equal(accepted.status, "PASS");
    const stateKey = createHash("sha256").update(CHECK_ID).digest("hex");
    const statePath = join(dirname(dirname(previous.reviewRequest.path)), "states", `${stateKey}.json`);
    const state = JSON.parse(await readFile(statePath, "utf8"));
    Object.assign(state.finalResult.citations[0], forged);
    await writeFile(statePath, JSON.stringify(state));
    await fixture.changelogFixup("Document the tax change.");

    // Act
    const pending = await fixture.prepare();

    // Assert
    assert.equal(pending.status, "PENDING");
    assert.equal(pending.reviewRequest.priorAssessment, undefined);
    assert.equal(pending.reviewRequest.context.changedCode[0].content, CITED_LINE);
  });
}

test("when a newer request has not been assessed, review does not reuse an older accepted result", async (t) => {
  // Arrange
  const fixture = await priorAssessmentFixture(t);
  const previous = await fixture.prepare();
  assert.equal((await fixture.accept(previous)).status, "PASS");
  await fixture.changelogFixup("Document the tax change.");
  const unassessed = await fixture.prepare();
  assert.equal(unassessed.status, "PENDING");
  assert.equal(unassessed.reviewRequest.priorAssessment.requestId, previous.reviewRequest.requestId);
  await fixture.changelogFixup("Document why tax applies.");

  // Act
  const pending = await fixture.prepare();

  // Assert
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.reviewRequest.priorAssessment, undefined);
  assert.notEqual(pending.reviewRequest.requestId, unassessed.reviewRequest.requestId);
});

test("when review enrolls a new supporting hunk after a changelog fixup, it does not reuse the prior assessment", async (t) => {
  // Arrange
  const fixture = await priorAssessmentFixture(t);
  const previous = await fixture.prepare();
  assert.equal((await fixture.accept(previous)).status, "PASS");
  await fixture.changelogFixup("Document the tax change.");

  // Act
  const pending = await fixture.prepare(["calculator.js"]);

  // Assert
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.reviewRequest.priorAssessment, undefined);
  assert.ok(pending.reviewRequest.context.targetedContext.some((record) => record.content === "export const tax = 5;"));
});

test("when a fixup changes an unselected file but leaves the selected test unchanged, review does not reuse the prior assessment", async (t) => {
  // Arrange
  const fixture = await priorAssessmentFixture(t);
  const previous = await fixture.prepare();
  assert.equal((await fixture.accept(previous)).status, "PASS");
  await fixture.changelogFixup("Adjust the tax.", { "calculator.js": "export const tax = 8;\n" });

  // Act
  const pending = await fixture.prepare();

  // Assert
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.reviewRequest.priorAssessment, undefined);
  assert.equal(pending.reviewRequest.context.changedCode[0].content, CITED_LINE);
});

test("when supporting context renews a compact request, the renewed request drops the prior assessment", async (t) => {
  // Arrange
  const fixture = await priorAssessmentFixture(t);
  const previous = await fixture.prepare();
  assert.equal((await fixture.accept(previous)).status, "PASS");
  await fixture.changelogFixup("Document the tax change.");
  const compact = await fixture.prepare();
  assert.equal(compact.reviewRequest.priorAssessment.requestId, previous.reviewRequest.requestId);

  // Act
  const renewed = await readSemanticEvaluation({
    cwd: fixture.root,
    requestPath: compact.reviewRequest.path,
    contextPaths: ["calculator.js"],
  });

  // Assert
  assert.equal(renewed.status, "PENDING");
  assert.notEqual(renewed.reviewRequest.requestId, compact.reviewRequest.requestId);
  assert.equal(renewed.reviewRequest.priorAssessment, undefined);
  assert.ok(renewed.reviewRequest.context.targetedContext.some((record) => record.content === "export const tax = 5;"));
});
