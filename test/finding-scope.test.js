import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { formatVerificationResults } from "#root/omp-plugin/reporters.js";
import { captureSemanticContext } from "#root/omp-plugin/semantic-context.js";
import { readSemanticDiagnostics } from "#root/omp-plugin/semantic-diagnostics.js";
import { completeSemanticEvaluation, readSemanticEvaluation } from "#root/omp-plugin/semantic-evaluations.js";
import { runAutomaticVerification, runAutomaticVerificationForPaths } from "#root/omp-plugin/verifications.js";

const CLI = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));
const ID = "publisher:values";
const CHANGED = {
  path: "src/value.js",
  line: 1,
  quote: "export const value = -1;",
};
const UNCHANGED = {
  path: "src/value.js",
  line: 2,
  quote: "export const untouched = -2;",
};
const UNCHANGED_CALCULATION = {
  path: "src/value.js",
  line: 3,
  quote: "export const computed = Math.sqrt(value);",
};
const LATE_LINE = 49;
const UNCHANGED_SOURCE = [
  UNCHANGED.quote,
  UNCHANGED_CALCULATION.quote,
  ...Array.from({ length: 45 }, (_, index) => `// unchanged context ${index + 4}`),
  "export const late = 1;",
  "",
].join("\n");
const CALLER = {
  path: "src/caller.js",
  line: 2,
  quote: "export const result = Math.sqrt(value);",
};
const LEGACY = {
  path: "src/legacy.js",
  line: 1,
  quote: "export const legacy = -10;",
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-findings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageDirectory = join(root, "plugins", "node_modules");
  const provider = join(packageDirectory, "publisher");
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
            id: ID,
            label: "Values",
            description: "Keep exported values nonnegative.",
            mode: "agentic",
            contract: "./contract.json",
            pathTriggers: ["src/*.js"],
          },
        ],
      },
    }),
  );
  await writeFile(join(provider, "standard.md"), "# Values\nExported values must be nonnegative.\n");
  await writeFile(
    join(provider, "contract.json"),
    JSON.stringify({
      version: 1,
      standardId: ID,
      source: "./standard.md",
      gold: "Exported values must be nonnegative.",
      requiredContext: ["changed-code"],
      rubric: [{ id: "nonnegative", question: "Are exported values nonnegative?" }],
    }),
  );
  await writeFile(join(root, CHANGED.path), `export const value = 1;\n${UNCHANGED_SOURCE}`);
  await writeFile(
    join(root, "src/caller.js"),
    'import { value } from "./value.js";\nexport const result = Math.sqrt(value);\n',
  );
  await writeFile(join(root, LEGACY.path), `${LEGACY.quote}\n`);
  const git = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Finding scope tests");
  git("config", "user.email", "findings@example.invalid");
  git("add", ".");
  git("commit", "--quiet", "-m", "baseline");
  const baseRef = git("rev-parse", "HEAD");
  await writeFile(join(root, CHANGED.path), `${CHANGED.quote}\n${UNCHANGED_SOURCE}`);
  git("add", "src/value.js");
  git("commit", "--quiet", "-m", "change value");
  const headCommit = git("rev-parse", "HEAD");
  const prepare = async (options = {}) =>
    (
      await runAutomaticVerificationForPaths({
        cwd: root,
        packageDirectory,
        baseRef,
        ...options,
      })
    )[0];
  return { root, provider, packageDirectory, baseRef, headCommit, git, prepare };
}

function numberedLines(count, formatLine) {
  return Array.from({ length: count }, (_, index) => formatLine(index + 1));
}

function commitFiles(git, message, ...paths) {
  git("add", ...paths);
  git("commit", "--quiet", "-m", message);
}

function runAutomatic(root, base, ...args) {
  return spawnSync(process.execPath, [CLI, "automatic", "--base", base, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent") },
  });
}

function assertCompleteBindingGuide(context, guide) {
  assert.deepEqual(context.missingGuidancePaths, []);
  assert.ok(
    context.guidanceRequirements.some(
      (record) => record.path === "README.md" && record.requiredBy.includes(CHANGED.path),
    ),
  );
  const chunks = context.projectGuidance.filter((record) => record.path === "README.md");
  assert.ok(chunks.length > 1, "the binding README must be admitted in chunks");
  assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk.content) <= 16_000));
  assert.equal(chunks.map((chunk) => chunk.content).join("\n"), guide);
}

function failure(prepared, findings, citations = [CHANGED]) {
  return {
    requestId: prepared.reviewRequest.requestId,
    status: "FAIL",
    summary: "The delivery violates the standard.",
    rationale: "A negative export violates the nonnegative requirement.",
    findings,
    citations,
  };
}

async function evaluate(f, prepared, assessment) {
  return completeSemanticEvaluation({ cwd: f.root, requestPath: prepared.reviewRequest.path, assessment });
}

function findingAt(citation, summary) {
  return {
    path: citation.path,
    line: citation.line,
    summary,
  };
}

test("when legacy context is captured, it cannot become a finding without attributed regression evidence", async (t) => {
  // Arrange
  const f = await fixture(t);
  const initial = await f.prepare();
  const prepared = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: initial.reviewRequest.path,
    contextPaths: ["src/legacy.js"],
  });
  const citations = [CHANGED, LEGACY];
  const changedFinding = findingAt(CHANGED, "The changed export is negative.");

  // Act
  const rejected = await evaluate(
    f,
    prepared,
    failure(prepared, [findingAt(LEGACY, "Legacy value is negative.")], citations),
  );
  const accepted = await evaluate(f, prepared, failure(prepared, [changedFinding], citations));

  // Assert
  assert.equal(rejected.status, "BLOCKED");
  assert.match(rejected.evidence, /unchanged-context finding introducedBy/);
  assert.equal(accepted.status, "FAIL");
  assert.deepEqual(accepted.findings, [changedFinding]);
  assert.match(accepted.evidence, /src\/legacy.js/);
});

test("when a file has changed and unchanged lines, only exact citations to changed lines support direct findings", async (t) => {
  // Arrange
  const f = await fixture(t);
  const prepared = await f.prepare();
  const unchangedFinding = findingAt(UNCHANGED, "Untouched export is negative.");
  const changedFinding = findingAt(CHANGED, "Changed export is negative.");

  // Act
  const wrongLine = await evaluate(f, prepared, failure(prepared, [unchangedFinding]));
  const unchangedLine = await evaluate(f, prepared, failure(prepared, [unchangedFinding], [CHANGED, UNCHANGED]));
  const accepted = await evaluate(f, prepared, failure(prepared, [changedFinding], [CHANGED, UNCHANGED]));

  // Assert
  assert.equal(wrongLine.status, "BLOCKED");
  assert.match(wrongLine.evidence, /requires an exact captured source citation: src\/value\.js:2/);
  assert.equal(unchangedLine.status, "BLOCKED");
  assert.match(unchangedLine.evidence, /unchanged-context finding introducedBy/);
  assert.equal(accepted.status, "FAIL", accepted.evidence);
  assert.equal(accepted.scope.mode, "changed-lines");
  assert.deepEqual(accepted.scope.lineRanges, {
    "src/value.js": [[1, 1]],
  });
  assert.deepEqual(accepted.findings, [changedFinding]);
});

test("when an unchanged line regresses in the same file, its finding requires an actually changed introducer line", async (t) => {
  // Arrange
  const f = await fixture(t);
  const prepared = await f.prepare();
  const finding = {
    ...findingAt(UNCHANGED_CALCULATION, "Unchanged calculation now exports NaN."),
    introducedBy: CHANGED.path,
    introducedByLine: UNCHANGED.line,
    regression: "The changed negative input makes the existing square root return NaN.",
  };
  const citations = [CHANGED, UNCHANGED, UNCHANGED_CALCULATION];

  // Act
  const wrongIntroducer = await evaluate(f, prepared, failure(prepared, [finding], citations));
  const causalFinding = {
    ...finding,
    introducedByLine: CHANGED.line,
  };
  const accepted = await evaluate(f, prepared, failure(prepared, [causalFinding], citations));

  // Assert
  assert.equal(wrongIntroducer.status, "BLOCKED");
  assert.match(wrongIntroducer.evidence, /requires a cited changed line: src\/value\.js:2/);
  assert.equal(accepted.status, "FAIL", accepted.evidence);
  assert.deepEqual(accepted.findings, [causalFinding]);
});

test("when a request with whole-file cleanup is reconciled, untouched lines remain eligible", async (t) => {
  // Arrange
  const f = await fixture(t);
  const wholeFilePaths = [CHANGED.path];
  const prepared = await f.prepare({
    wholeFilePaths,
  });
  f.git("commit", "--quiet", "--allow-empty", "-m", "update delivery head");
  const finding = findingAt(UNCHANGED, "Clean up the untouched negative export.");

  // Act
  const renewed = await evaluate(f, prepared, failure(prepared, [finding], [UNCHANGED]));
  const accepted = await evaluate(f, renewed, failure(renewed, [finding], [UNCHANGED]));

  // Assert
  assert.equal(renewed.status, "PENDING");
  assert.notEqual(renewed.reviewRequest.requestId, prepared.reviewRequest.requestId);
  assert.deepEqual(renewed.reviewRequest.scope.automatic.delivery.wholeFilePaths, wholeFilePaths);
  assert.equal(accepted.status, "FAIL", accepted.evidence);
  assert.deepEqual(accepted.findings, [finding]);
  assert.equal(accepted.scope.mode, "changed-lines-and-files");
  assert.deepEqual(accepted.scope.wholeFilePaths, wholeFilePaths);
  assert.match(formatVerificationResults([accepted]), /Whole-file cleanup: src\/value\.js/);
});

test("when a changed export breaks an unchanged caller, its cited causal attribution survives reporting", async (t) => {
  // Arrange
  const f = await fixture(t);
  const initial = await f.prepare();
  const findings = [
    {
      ...findingAt(CALLER, "The caller now exports NaN."),
      introducedBy: CHANGED.path,
      introducedByLine: CHANGED.line,
      regression: "The changed negative input makes the unchanged square root return NaN.",
    },
  ];

  // Act
  const unseen = await evaluate(f, initial, failure(initial, findings, [CHANGED, CALLER]));
  const prepared = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: initial.reviewRequest.path,
    callerContextPaths: ["src/caller.js"],
  });
  const accepted = await evaluate(f, prepared, failure(prepared, findings, [CHANGED, CALLER]));
  const report = formatVerificationResults([accepted]);

  // Assert
  assert.equal(unseen.status, "BLOCKED");
  assert.match(unseen.evidence, /citation src\/caller\.js:2 is not in the captured evidence/);
  assert.equal(accepted.status, "FAIL", accepted.evidence);
  assert.deepEqual(accepted.findings, findings);
  assert.match(report, /Finding: src\/caller.js:2: The caller now exports NaN/);
  assert.match(report, /Introduced by: src\/value.js:1/);
  assert.equal(accepted.scope.baseCommit, f.baseRef);
  assert.equal(accepted.scope.headCommit, f.headCommit);
});

const missingCitation = {
  path: "src/missing.js",
  line: 1,
};
for (const findings of [
  undefined,
  [],
  [
    {
      path: CHANGED.path,
      summary: "Missing finding line.",
    },
  ],
  [findingAt(missingCitation, "No captured evidence.")],
]) {
  test(`when FAIL has ${findings === undefined ? "no" : JSON.stringify(findings)} attribution, correction can still complete the request`, async (t) => {
    // Arrange
    const f = await fixture(t);
    const prepared = await f.prepare();

    // Act
    const rejected = await evaluate(f, prepared, failure(prepared, findings));
    const accepted = await evaluate(f, prepared, failure(prepared, [findingAt(CHANGED, "Negative export.")]));

    // Assert
    assert.equal(rejected.status, "BLOCKED");
    assert.equal(rejected.summary, "Semantic assessment is invalid");
    assert.equal(accepted.status, "FAIL");
    assert.equal(accepted.evaluation.requestId, prepared.reviewRequest.requestId);
  });
}

test("when a named regression introducer is outside the selected delivery, its finding is rejected", async (t) => {
  // Arrange
  const f = await fixture(t);
  const initial = await f.prepare();
  const prepared = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: initial.reviewRequest.path,
    contextPaths: ["src/caller.js", "src/legacy.js"],
  });
  const findings = [
    {
      ...findingAt(CALLER, "Broken caller."),
      introducedBy: LEGACY.path,
      introducedByLine: LEGACY.line,
      regression: "The legacy export is negative.",
    },
  ];

  // Act
  const result = await evaluate(f, prepared, failure(prepared, findings, [CHANGED, CALLER, LEGACY]));

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /requires a cited changed line/);
});

test("when delivery changes before assessment, old findings are discarded and the new scope must be reviewed", async (t) => {
  // Arrange
  const f = await fixture(t);
  const prepared = await f.prepare();
  await writeFile(join(f.root, CHANGED.path), `export const value = 2;\n${UNCHANGED_SOURCE}`);
  f.git("add", "src/value.js");
  f.git("commit", "--quiet", "-m", "repair value");

  // Act
  const renewed = await evaluate(f, prepared, failure(prepared, [findingAt(CHANGED, "Negative export.")]));

  // Assert
  assert.equal(renewed.status, "PENDING");
  assert.notEqual(renewed.reviewRequest.requestId, prepared.reviewRequest.requestId);
  assert.equal(renewed.reviewRequest.scope.automatic.delivery.headCommit, f.git("rev-parse", "HEAD"));
  assert.equal(renewed.findings, undefined);
});

test("when a line is deleted after an intermediate edit, only the merge-base source authenticates its finding", async (t) => {
  // Arrange
  const f = await fixture(t);
  const intermediate = {
    ...LEGACY,
    quote: "export const legacy = 5;",
  };
  await writeFile(join(f.root, LEGACY.path), `${intermediate.quote}\n`);
  f.git("add", LEGACY.path);
  f.git("commit", "--quiet", "-m", "intermediate legacy edit");
  const prepared = await f.prepare();
  await rm(join(f.root, LEGACY.path));
  f.git("add", LEGACY.path);
  f.git("commit", "--quiet", "-m", "remove a required export");
  const finding = findingAt(LEGACY, "The required legacy export was removed.");
  const renewed = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: prepared.reviewRequest.path,
  });

  // Act
  const wrongBase = await evaluate(f, renewed, failure(renewed, [finding], [intermediate]));
  const accepted = await evaluate(f, renewed, failure(renewed, [finding], [LEGACY]));

  // Assert
  assert.equal(wrongBase.status, "BLOCKED");
  assert.match(wrongBase.evidence, /does not match the captured source excerpt/);
  assert.equal(accepted.status, "FAIL", accepted.evidence);
  assert.deepEqual(accepted.findings, [
    {
      ...finding,
      state: "deleted",
    },
  ]);
  assert.deepEqual(accepted.scope.deletedPaths, [LEGACY.path]);
  assert.match(formatVerificationResults([accepted]), /Finding: src\/legacy\.js:1 \(deleted\)/);
});

test("when a file is renamed without edits, neither path authorizes findings on its unchanged source", async (t) => {
  // Arrange
  const f = await fixture(t);
  const renamed = {
    ...LEGACY,
    path: "src/renamed.js",
  };
  f.git("mv", LEGACY.path, renamed.path);
  f.git("commit", "--quiet", "-m", "rename the legacy export without editing");
  const prepared = await f.prepare();

  // Act
  const source = await evaluate(
    f,
    prepared,
    failure(prepared, [findingAt(LEGACY, "Old-path legacy export.")], [CHANGED, LEGACY]),
  );
  const target = await evaluate(
    f,
    prepared,
    failure(prepared, [findingAt(renamed, "New-path legacy export.")], [CHANGED, renamed]),
  );

  // Assert
  assert.equal(source.status, "BLOCKED");
  assert.match(source.evidence, /unchanged-context finding introducedBy/);
  assert.equal(target.status, "BLOCKED");
  assert.match(target.evidence, /unchanged-context finding introducedBy/);
});

test("when a finding is outside eligible lines, checkpoints and final aggregation both reject it", async (t) => {
  // Arrange
  const f = await fixture(t);
  const prepared = await f.prepare();
  const batch = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: prepared.reviewRequest.path,
    continuation: true,
  });
  const changedFinding = findingAt(CHANGED, "Changed export is negative.");
  const unchangedFinding = findingAt(UNCHANGED, "Untouched export is negative.");
  const citations = [CHANGED, UNCHANGED];
  const batchAssessment = {
    ...failure(batch, [unchangedFinding], citations),
    batchIndex: 0,
    crossBatchNotes: "The only batch contains the complete value source.",
  };

  // Act
  const rejectedBatch = await evaluate(f, batch, batchAssessment);
  const aggregate = await evaluate(f, batch, {
    ...batchAssessment,
    findings: [changedFinding],
  });
  const aggregateAssessment = {
    ...failure(aggregate, [unchangedFinding], citations),
    coveredBatches: [0],
  };
  const rejectedAggregate = await evaluate(f, aggregate, aggregateAssessment);
  const accepted = await evaluate(f, aggregate, {
    ...aggregateAssessment,
    findings: [changedFinding],
  });

  // Assert
  assert.equal(rejectedBatch.status, "BLOCKED");
  assert.match(rejectedBatch.evidence, /unchanged-context finding introducedBy/);
  assert.equal(aggregate.reviewRequest.continuation.phase, "aggregate");
  assert.equal(rejectedAggregate.status, "BLOCKED");
  assert.match(rejectedAggregate.evidence, /unchanged-context finding introducedBy/);
  assert.equal(accepted.status, "FAIL", accepted.evidence);
  assert.deepEqual(accepted.findings, [changedFinding]);
});

test("when a provider declares scoped execution, it receives only matching delivery paths and owns its findings", async (t) => {
  // Arrange
  const f = await fixture(t);
  await writeFile(join(f.root, "src/saved.js"), "BROKEN saved work\n");
  await writeFile(join(f.root, "notes.txt"), "An unmatched delivery path.\n");
  f.git("add", "notes.txt");
  f.git("commit", "--quiet", "-m", "Add delivery notes");
  const headCommit = f.git("rev-parse", "HEAD");
  await writeFile(
    join(f.provider, "package.json"),
    JSON.stringify({
      name: "publisher",
      version: "1.0.0",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: ID,
            label: "Values",
            description: "Check selected files.",
            entry: "./check.mjs",
            pathTriggers: ["src/*.js"],
            executionScope: "changed-files",
          },
        ],
      },
    }),
  );
  await writeFile(
    join(f.provider, "check.mjs"),
    `import { readFileSync } from "node:fs";
const paths = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
const broken = paths.filter(path => readFileSync(path, "utf8").includes("BROKEN"));
console.log(JSON.stringify({ status: broken.length ? "FAIL" : "PASS", summary: broken.length ? "Broken selected source" : "Selected source is intact", evidence: paths.join(", ") }));
`,
  );

  // Act
  const run = spawnSync(process.execPath, [CLI, "automatic", "--base", f.baseRef, "src/value.js"], {
    cwd: f.root,
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: join(f.root, "agent") },
  });
  const [result] = JSON.parse(run.stdout);

  // Assert
  assert.equal(run.status, 0, run.stderr);
  assert.equal(result.status, "PASS");
  assert.equal(result.evidence, "src/value.js");
  assert.deepEqual(result.scope.changedPaths, ["src/value.js"]);
  assert.equal(result.scope.attribution, "provider-owned");
  assert.equal(result.scope.headCommit, headCommit);
});

test("when a pull request spans several commits, commit review captures tip hunks and final review includes earlier changes", async (t) => {
  // Arrange
  const f = await fixture(t);
  await writeFile(join(f.root, LEGACY.path), "export const legacy = -11;\n");
  f.git("add", LEGACY.path);
  f.git("commit", "--quiet", "-m", "change the earlier-only file");
  const parent = f.git("rev-parse", "HEAD");
  const lateQuote = "export const late = -3;";
  await writeFile(
    join(f.root, CHANGED.path),
    `${CHANGED.quote}\n${UNCHANGED_SOURCE.replace("export const late = 1;", lateQuote)}`,
  );
  f.git("add", CHANGED.path);
  f.git("commit", "--quiet", "-m", "change a distant line in the value file");
  const head = f.git("rev-parse", "HEAD");

  // Act
  const current = await f.prepare({ reviewScope: "commit" });
  const final = await f.prepare({ reviewScope: "final" });

  // Assert
  assert.equal(current.status, "PENDING", current.evidence);
  assert.equal(final.status, "PENDING", final.evidence);
  assert.deepEqual(current.reviewRequest.scope.changedPaths, [CHANGED.path]);
  assert.deepEqual(current.reviewRequest.context.changedCode, [
    {
      path: CHANGED.path,
      state: "present",
      reference: `${head}:${CHANGED.path}`,
      source: "changed-code",
      partial: true,
      startLine: LATE_LINE,
      endLine: LATE_LINE,
      content: lateQuote,
    },
    {
      path: CHANGED.path,
      state: "deleted",
      reference: `${parent}:${CHANGED.path}`,
      source: "changed-code",
      partial: true,
      startLine: LATE_LINE,
      endLine: LATE_LINE,
      content: "export const late = 1;",
    },
  ]);
  assert.equal(current.scope.baseCommit, f.baseRef);
  assert.equal(current.scope.comparisonCommit, parent);
  assert.deepEqual(final.reviewRequest.scope.changedPaths, [LEGACY.path, CHANGED.path]);
  assert.equal(final.scope.comparisonCommit, f.baseRef);
  assert.deepEqual(final.scope.lineRanges[CHANGED.path], [
    [1, 1],
    [LATE_LINE, LATE_LINE],
  ]);
  assert.doesNotMatch(JSON.stringify(final.reviewRequest.context), /unchanged context|export const untouched/);
});

test("when a rename also removes a line, the citation authenticates the old source path and coordinates", async (t) => {
  // Arrange
  const f = await fixture(t);
  const renamedPath = "src/renamed.js";
  f.git("mv", CHANGED.path, renamedPath);
  await writeFile(
    join(f.root, renamedPath),
    `${CHANGED.quote}\n${UNCHANGED_SOURCE.replace(`${UNCHANGED.quote}\n`, "")}`,
  );
  f.git("add", renamedPath);
  f.git("commit", "--quiet", "-m", "rename source and remove an export");
  const prepared = await f.prepare({ reviewScope: "commit" });
  const deletion = {
    ...UNCHANGED,
    path: renamedPath,
    state: "deleted",
  };
  const finding = findingAt(deletion, "The rename also removed a required export.");

  // Act
  const wrongSide = await evaluate(f, prepared, failure(prepared, [finding], [{ ...deletion, state: "present" }]));
  const accepted = await evaluate(f, prepared, failure(prepared, [finding], [deletion]));

  // Assert
  assert.equal(wrongSide.status, "BLOCKED");
  assert.equal(accepted.status, "FAIL", accepted.evidence);
  assert.deepEqual(accepted.citations, [
    {
      ...deletion,
      reference: `${f.headCommit}:${CHANGED.path}`,
    },
  ]);
  assert.deepEqual(accepted.findings, [{ ...finding, state: "deleted" }]);
  assert.deepEqual(accepted.scope.removedLineRanges, { [renamedPath]: [[2, 2]] });
  assert.deepEqual(accepted.scope.renames, [{ from: CHANGED.path, to: renamedPath }]);
});

test("when a previously edited file is removed, commit and final review authenticate the removal against their own comparison revisions", async (t) => {
  // Arrange
  const f = await fixture(t);
  const precedingHead = { ...LEGACY, quote: "export const legacy = -15;", state: "deleted" };
  await writeFile(join(f.root, LEGACY.path), `${precedingHead.quote}\n`);
  f.git("add", LEGACY.path);
  f.git("commit", "--quiet", "-m", "edit legacy on the PR");
  const parent = f.git("rev-parse", "HEAD");
  await rm(join(f.root, LEGACY.path));
  f.git("add", LEGACY.path);
  f.git("commit", "--quiet", "-m", "remove legacy");

  const finding = findingAt(LEGACY, "The required export was removed.");

  // Act
  const current = await f.prepare({ reviewScope: "commit" });
  const rejected = await evaluate(f, current, failure(current, [finding], [LEGACY]));
  const commitResult = await evaluate(f, current, failure(current, [finding], [precedingHead]));
  const final = await f.prepare({ reviewScope: "final" });
  const finalResult = await evaluate(f, final, failure(final, [finding], [LEGACY]));

  // Assert
  assert.equal(rejected.status, "BLOCKED");
  assert.equal(commitResult.status, "FAIL", commitResult.evidence);
  assert.equal(commitResult.citations[0].reference, `${parent}:${LEGACY.path}`);
  assert.equal(finalResult.status, "FAIL", finalResult.evidence);
  assert.equal(finalResult.citations[0].reference, `${f.baseRef}:${LEGACY.path}`);
});

test("when commit and final reviews cover identical hunks, final review cannot reuse the commit verdict", async (t) => {
  // Arrange
  const f = await fixture(t);
  const current = await f.prepare({
    reviewScope: "commit",
    reuseExisting: true,
  });
  const recorded = await evaluate(f, current, failure(current, [findingAt(CHANGED, "Negative value.")]));

  // Act
  const reused = await f.prepare({
    reviewScope: "commit",
    reuseExisting: true,
  });
  const final = await f.prepare({
    reviewScope: "final",
    reuseExisting: true,
  });
  const outdated = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: current.reviewRequest.path,
    resume: true,
  });

  // Assert
  assert.equal(recorded.status, "FAIL", recorded.evidence);
  assert.equal(reused.evaluation.requestId, recorded.evaluation.requestId);
  assert.equal(final.status, "PENDING", final.evidence);
  assert.notEqual(final.reviewRequest.context.fingerprint, current.reviewRequest.context.fingerprint);
  assert.equal(final.scope.comparisonCommit, current.scope.comparisonCommit);
  assert.equal(final.scope.reviewScope, "final");
  assert.equal(outdated.status, "SUPERSEDED");
  assert.equal(outdated.reviewRequest, undefined);
});

async function viewedTipFixture(t) {
  const f = await fixture(t);
  const baseRef = "target";
  f.git("branch", baseRef, f.baseRef);
  await writeFile(join(f.root, CHANGED.path), `export const value = 2;\n${UNCHANGED_SOURCE}`);
  await writeFile(join(f.root, LEGACY.path), "export const legacy = 11;\n");
  await writeFile(join(f.root, "notes.txt"), "Other changed source\n");
  commitFiles(f.git, "change three paths", CHANGED.path, LEGACY.path, "notes.txt");
  const delivery = await captureDeliveryScope({ repositoryRoot: f.root, baseRef, reviewScope: "commit" });
  const prepareViewed = async () =>
    (
      await runAutomaticVerification({
        cwd: f.root,
        packageDirectory: f.packageDirectory,
        changedPaths: delivery.changedPaths,
        delivery,
        viewedPaths: new Set([LEGACY.path, "notes.txt"]),
      })
    ).find((result) => result.status === "PENDING");
  return { ...f, baseRef, prepareViewed };
}

test("when a narrowed semantic request resumes on the same revisions, only previously skipped matches stay skipped", async (t) => {
  // Arrange
  const { root, provider, prepareViewed } = await viewedTipFixture(t);
  const prepared = await prepareViewed();
  const requestPath = prepared.reviewRequest.path;

  // Act
  const resumed = await readSemanticEvaluation({ cwd: root, requestPath, resume: true });
  const manifestPath = join(provider, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.omp.verifications[0].pathTriggers.push("notes.txt");
  await writeFile(manifestPath, JSON.stringify(manifest));
  const reconciled = await readSemanticEvaluation({ cwd: root, requestPath, resume: true });

  // Assert
  assert.equal(resumed.status, "PENDING", resumed.evidence);
  assert.equal(resumed.reviewRequest.path, requestPath);
  assert.deepEqual(resumed.reviewRequest.scope.changedPaths, [CHANGED.path]);
  assert.equal(reconciled.status, "PENDING", reconciled.evidence);
  assert.notEqual(reconciled.reviewRequest.path, requestPath);
  assert.deepEqual(reconciled.reviewRequest.scope.changedPaths, ["notes.txt", CHANGED.path]);
});

test("when a newer automatic request skips viewed matches, an older full tip request cannot resume it", async (t) => {
  // Arrange
  const f = await viewedTipFixture(t);
  const full = await f.prepare({ baseRef: f.baseRef, reviewScope: "commit" });
  const routine = await f.prepareViewed();

  // Act
  const resumed = await readSemanticEvaluation({ cwd: f.root, requestPath: full.reviewRequest.path, resume: true });

  // Assert
  assert.deepEqual(full.reviewRequest.scope.changedPaths, [LEGACY.path, CHANGED.path]);
  assert.deepEqual(routine.reviewRequest.scope.changedPaths, [CHANGED.path]);
  assert.equal(resumed.status, "SUPERSEDED");
  assert.equal(resumed.reviewRequest, undefined);
});

for (const movedRevision of ["base", "head"]) {
  test(`when the delivery ${movedRevision} changes, a semantic request restores previously skipped files`, async (t) => {
    // Arrange
    const { root, git, baseRef, headCommit, prepareViewed } = await viewedTipFixture(t);
    const prepared = await prepareViewed();
    if (movedRevision === "base") {
      git("update-ref", `refs/heads/${baseRef}`, headCommit);
    } else {
      await writeFile(join(root, CHANGED.path), `export const value = 3;\n${UNCHANGED_SOURCE}`);
      await writeFile(join(root, LEGACY.path), "export const legacy = 12;\n");
      commitFiles(git, "change source again", CHANGED.path, LEGACY.path);
    }

    // Act
    const reconciled = await readSemanticEvaluation({
      cwd: root,
      requestPath: prepared.reviewRequest.path,
      resume: true,
    });

    // Assert
    assert.equal(reconciled.status, "PENDING", reconciled.evidence);
    assert.notEqual(reconciled.reviewRequest.path, prepared.reviewRequest.path);
    assert.deepEqual(reconciled.reviewRequest.scope.changedPaths, [LEGACY.path, CHANGED.path]);
  });
}

test("when an automatic hunk review is renewed, context cannot widen it and continuation retains both captured sides", async (t) => {
  // Arrange
  const after = { ...CHANGED, quote: "export const value", state: "present" };
  const before = { ...after, state: "deleted" };
  const deletedFinding = { ...findingAt(before, "The previous value was removed."), state: "deleted" };
  const f = await fixture(t);
  const current = await f.prepare({ reviewScope: "commit" });

  // Act
  const widened = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: current.reviewRequest.path,
    contextPaths: [CHANGED.path],
  });
  const batch = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: current.reviewRequest.path,
    continuation: true,
  });
  const checkpoint = await evaluate(f, batch, {
    ...failure(batch, [deletedFinding], [after, before]),
    batchIndex: 0,
    crossBatchNotes: "Both sides of the replacement were captured in this checkpoint.",
  });
  const aggregate = await evaluate(f, checkpoint, {
    ...failure(checkpoint, [deletedFinding], [after, before]),
    coveredBatches: [0],
  });

  // Assert
  assert.equal(widened.status, "BLOCKED");
  assert.equal(batch.reviewRequest.scope.automatic.delivery.reviewScope, "commit");
  assert.equal(
    batch.reviewRequest.context.changedCode.some((record) => record.content?.includes(UNCHANGED.quote)),
    false,
  );
  assert.equal(checkpoint.reviewRequest.continuation.phase, "aggregate");
  assert.equal(aggregate.status, "FAIL", aggregate.evidence);
  assert.deepEqual(aggregate.findings, [deletedFinding]);
  assert.equal(aggregate.scope.reviewScope, "commit");
});

test("when changed source is binary, other citable hunks cannot make the review complete", async (t) => {
  // Arrange
  const f = await fixture(t);
  const path = "src/binary.js";
  await writeFile(join(f.root, path), Buffer.from("binary\0content"));
  f.git("add", path);
  f.git("commit", "--quiet", "-m", "add binary source");
  const prepared = await f.prepare({ reviewScope: "final" });

  // Act
  const result = await evaluate(f, prepared, failure(prepared, [findingAt(CHANGED, "Negative value.")]));

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /src\/binary\.js.*binary or is not UTF-8 text/);
  assert.equal(prepared.reviewRequest.context.changedCode.find((record) => record.path === path).content, undefined);
});

test("when a delivery mixes edits, additions, removals, and renames, hunk evidence stays exact and unavailable paths stay isolated", async (t) => {
  // Arrange
  const f = await fixture(t);
  const edited = "src/edited [1]\tvalue.js";
  const unselected = "src/edited 1\tvalue.js";
  const added = "src/z added.js";
  const renamedFrom = "src/old [2]\tname.js";
  const renamedTo = "src/renamed [2] name.js";
  const changedLink = "src/link.js";
  const supportingLink = "src/a supporting link.js";
  const omittedText = "export const unselected = 'must not enter the review';";
  const renameSource = (value) =>
    [
      "// This implementation detail is unchanged across both sides of the rename.",
      `export const setting = ${value};`,
      "// Its consumers stay unchanged even though the exported setting changes.",
      "",
    ].join("\n");

  await writeFile(join(f.root, edited), "export const edited = 1;\n");
  await writeFile(join(f.root, unselected), "export const unselected = 'old';\n");
  await writeFile(join(f.root, renamedFrom), renameSource(1));
  commitFiles(f.git, "record original files", ".");
  const base = f.git("rev-parse", "HEAD");

  await writeFile(join(f.root, edited), "export const edited = 2;\n");
  await writeFile(join(f.root, unselected), `${omittedText}\n`);
  await writeFile(join(f.root, added), "export const added = true;\n");
  await rm(join(f.root, LEGACY.path));
  await rm(join(f.root, renamedFrom));
  await writeFile(join(f.root, renamedTo), renameSource(2));
  await symlink("value.js", join(f.root, changedLink));
  await symlink("value.js", join(f.root, supportingLink));
  commitFiles(f.git, "deliver mixed source changes", ".");
  const head = f.git("rev-parse", "HEAD");
  const delivery = await captureDeliveryScope({ repositoryRoot: f.root, baseRef: base, reviewScope: "final" });

  // Act
  const changedPaths = [edited, changedLink, added];
  const { context } = await captureSemanticContext({
    repositoryRoot: f.root,
    delivery,
    changedPaths,
    contextPaths: [supportingLink, LEGACY.path, renamedTo],
  });

  // Assert
  assert.deepEqual(context.changedPaths, changedPaths);
  assert.deepEqual(context.missingChangedPaths, [changedLink]);
  assert.deepEqual(context.missingContextPaths, [supportingLink]);
  assert.deepEqual(context.changedCode, [
    {
      path: edited,
      state: "present",
      reference: `${head}:${edited}`,
      source: "changed-code",
      partial: true,
      startLine: 1,
      endLine: 1,
      content: "export const edited = 2;",
    },
    {
      path: edited,
      state: "deleted",
      reference: `${base}:${edited}`,
      source: "changed-code",
      partial: true,
      startLine: 1,
      endLine: 1,
      content: "export const edited = 1;",
    },
    {
      path: changedLink,
      state: "unavailable",
      reason: `changed hunk source is not a supported regular Git blob: ${changedLink}`,
    },
    {
      path: added,
      state: "present",
      reference: `${head}:${added}`,
      source: "changed-code",
      partial: true,
      startLine: 1,
      endLine: 1,
      content: "export const added = true;",
    },
  ]);
  assert.deepEqual(context.targetedContext, [
    {
      path: supportingLink,
      state: "unavailable",
      source: "supporting-hunk",
      reason: `changed hunk source is not a supported regular Git blob: ${supportingLink}`,
    },
    {
      path: LEGACY.path,
      state: "deleted",
      reference: `${base}:${LEGACY.path}`,
      source: "supporting-hunk",
      partial: true,
      startLine: 1,
      endLine: 1,
      content: LEGACY.quote,
    },
    {
      path: renamedTo,
      state: "present",
      reference: `${head}:${renamedTo}`,
      source: "supporting-hunk",
      partial: true,
      startLine: 2,
      endLine: 2,
      content: "export const setting = 2;",
    },
    {
      path: renamedTo,
      state: "deleted",
      reference: `${base}:${renamedFrom}`,
      source: "supporting-hunk",
      partial: true,
      startLine: 2,
      endLine: 2,
      content: "export const setting = 1;",
    },
  ]);
  assert.ok(delivery.changedPaths.includes(unselected));
  assert.ok(!JSON.stringify(context).includes(omittedText));
});

test("when automatic review admits large committed hunks, it captures both pinned sides and the complete binding README", async (t) => {
  // Arrange
  const f = await fixture(t);
  const guide = [
    "# Exported values",
    ...numberedLines(
      300,
      (line) => `${line}. Review both source revisions before certifying an exported value as nonnegative.`,
    ),
    "",
  ].join("\n");
  const valueRule = "review the applicable boundary before exporting a value and before exposing it to consumers.";
  const before = [
    ...numberedLines(180, (line) => `// Previous rule ${line}: ${valueRule}`),
    UNCHANGED.quote,
    "export const value = 1;",
  ];
  const after = [
    ...numberedLines(180, (line) => `// Updated rule ${line}: ${valueRule}`),
    UNCHANGED.quote,
    "export const value = 2;",
  ];

  await writeFile(join(f.root, "README.md"), guide);
  await writeFile(join(f.root, CHANGED.path), `${before.join("\n")}\n`);
  commitFiles(f.git, "add the binding guide and baseline source", "README.md", CHANGED.path);
  const base = f.git("rev-parse", "HEAD");

  await writeFile(join(f.root, CHANGED.path), `${after.join("\n")}\n`);
  await writeFile(join(f.root, LEGACY.path), "export const legacy = 10;\n");
  commitFiles(f.git, "update two ranges around an unchanged line", CHANGED.path, LEGACY.path);
  const head = f.git("rev-parse", "HEAD");

  const reviewCases = [
    { name: "default commit", args: [], reviewScope: "commit" },
    { name: "default final", args: ["--final-review"], reviewScope: "final" },
    {
      name: "final with a 64 KB changed-source cap",
      args: ["--final-review", "--max-source-bytes", "64000"],
      reviewScope: "final",
    },
  ];

  for (const { name, args, reviewScope } of reviewCases) {
    await t.test(name, () => {
      // Act
      const run = runAutomatic(f.root, base, ...args);

      // Assert
      assert.equal(run.status, 0, run.stderr);
      const [prepared] = JSON.parse(run.stdout);
      assert.equal(prepared.status, "PENDING", prepared.evidence);
      assert.equal(prepared.scope.reviewScope, reviewScope);
      assert.deepEqual(prepared.reviewRequest.missingContext, []);
      const { context } = prepared.reviewRequest;
      const hunks = context.changedCode.filter((record) => record.path === CHANGED.path);
      for (const { state, source, commit } of [
        { state: "present", source: after, commit: head },
        { state: "deleted", source: before, commit: base },
      ]) {
        const side = hunks.filter((record) => record.state === state);
        assert.ok(side.every((record) => record.reference === `${commit}:${CHANGED.path}`));
        const capturedLines = side.flatMap((record) =>
          record.content.split("\n").map((line, index) => [record.startLine + index, line]),
        );
        const changedLines = source
          .map((line, index) => [index + 1, line])
          .filter(([, line]) => line !== UNCHANGED.quote);
        assert.deepEqual(capturedLines, changedLines);
      }
      assert.ok(!JSON.stringify(context).includes(UNCHANGED.quote));
      assertCompleteBindingGuide(context, guide);
    });
  }
});

test("when an explicit hunk cap is too low, automatic review still captures binding guidance but cannot pass", async (t) => {
  // Arrange
  const f = await fixture(t);
  const guide = [
    "# Exported values",
    ...numberedLines(
      300,
      (line) => `${line}. Review both source revisions before certifying an exported value as nonnegative.`,
    ),
    "",
  ].join("\n");
  const valueRule = "review the applicable boundary before exporting a value and before exposing it to consumers.";
  const before = [
    ...numberedLines(180, (line) => `// Previous rule ${line}: ${valueRule}`),
    UNCHANGED.quote,
    "export const value = 1;",
  ];
  const after = [
    ...numberedLines(180, (line) => `// Updated rule ${line}: ${valueRule}`),
    UNCHANGED.quote,
    "export const value = 2;",
  ];
  const legacyUpdate = {
    ...LEGACY,
    quote: "export const legacy = 10;",
  };

  await writeFile(join(f.root, "README.md"), guide);
  await writeFile(join(f.root, CHANGED.path), `${before.join("\n")}\n`);
  commitFiles(f.git, "add the binding guide and baseline source", "README.md", CHANGED.path);
  const base = f.git("rev-parse", "HEAD");

  await writeFile(join(f.root, CHANGED.path), `${after.join("\n")}\n`);
  await writeFile(join(f.root, legacyUpdate.path), `${legacyUpdate.quote}\n`);
  commitFiles(f.git, "update two ranges around an unchanged line", CHANGED.path, legacyUpdate.path);

  // Act
  const run = runAutomatic(f.root, base, "--max-source-bytes", "16000");
  const [prepared] = JSON.parse(run.stdout);
  const result = await evaluate(f, prepared, {
    requestId: prepared.reviewRequest.requestId,
    status: "PASS",
    summary: "The changed legacy export is nonnegative.",
    rationale: "The updated declaration exports the positive constant 10.",
    citations: [legacyUpdate],
  });

  // Assert
  assert.equal(run.status, 0, run.stderr);
  const { context } = prepared.reviewRequest;
  assert.deepEqual(context.missingChangedPaths, [CHANGED.path]);
  assert.deepEqual(
    context.changedCode.filter((record) => record.path === CHANGED.path),
    [
      {
        path: CHANGED.path,
        state: "unavailable",
        reason: "changed hunks exceed the 16000-byte changed-source evidence limit",
      },
    ],
  );
  assertCompleteBindingGuide(context, guide);
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /could not capture changed files: src\/value\.js/);
});

test("when a single changed line exceeds the hunk chunk limit, automatic recovery does not substitute whole-file evidence", async (t) => {
  // Arrange
  const f = await fixture(t);
  await writeFile(join(f.root, CHANGED.path), `// ${"x".repeat(17_000)}\n${UNCHANGED_SOURCE}`);
  f.git("add", CHANGED.path);
  f.git("commit", "--quiet", "-m", "add an oversized changed line");

  // Act
  const prepared = await f.prepare({ reviewScope: "commit" });

  // Assert
  assert.match(prepared.evidence, /changed source line 1 exceeds the 16000-byte hunk chunk limit/);
  assert.deepEqual(prepared.reviewRequest.context.changedCode, [
    {
      path: CHANGED.path,
      state: "unavailable",
      reason: "changed source line 1 exceeds the 16000-byte hunk chunk limit",
    },
  ]);
});

test("when HEAD advances before resume, commit review renews against the new parent without adding earlier hunks", async (t) => {
  // Arrange
  const f = await fixture(t);
  const current = await f.prepare({ reviewScope: "commit" });
  await writeFile(
    join(f.root, CHANGED.path),
    `${CHANGED.quote}\n${UNCHANGED_SOURCE.replace("export const late = 1;", "export const late = -7;")}`,
  );
  f.git("add", CHANGED.path);
  f.git("commit", "--quiet", "-m", "change just the distant line");

  // Act
  const renewed = await readSemanticEvaluation({
    cwd: f.root,
    requestPath: current.reviewRequest.path,
    resume: true,
  });
  const older = await readSemanticDiagnostics({ cwd: f.root, requestPath: current.reviewRequest.path });
  const { lineage } = await readSemanticDiagnostics({ cwd: f.root, requestPath: renewed.reviewRequest.path });

  // Assert
  assert.equal(older.status, "UNKNOWN");
  assert.equal(older.currentId, null);
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  assert.notEqual(renewed.reviewRequest.requestId, current.reviewRequest.requestId);
  assert.equal(renewed.reviewRequest.scope.automatic.delivery.reviewScope, "commit");
  assert.equal(renewed.reviewRequest.scope.automatic.delivery.comparisonCommit, f.headCommit);
  assert.deepEqual(
    renewed.reviewRequest.context.changedCode.map((record) => record.startLine),
    [LATE_LINE, LATE_LINE],
  );
  assert.equal(lineage.current.reason, "delivery-scope-changed");
  assert.deepEqual(lineage.current.scope, {
    mode: "changed-lines",
    reviewScope: "commit",
    headCommit: f.git("rev-parse", "HEAD"),
    baseCommit: f.baseRef,
    comparisonCommit: f.headCommit,
  });
  const [predecessor] = lineage.predecessors;
  assert.equal(predecessor.requestId, current.reviewRequest.requestId);
  assert.deepEqual(predecessor.scope, {
    mode: "changed-lines",
    reviewScope: "commit",
    headCommit: f.headCommit,
    baseCommit: f.baseRef,
    comparisonCommit: f.baseRef,
  });
});

test("when hunk coordinates exceed committed source bounds, the capture does not substitute available file content", async (t) => {
  // Arrange
  const f = await fixture(t);
  const delivery = await captureDeliveryScope({
    repositoryRoot: f.root,
    baseRef: f.baseRef,
    reviewScope: "commit",
  });

  // Act
  const { context } = await captureSemanticContext({
    repositoryRoot: f.root,
    changedPaths: [CHANGED.path],
    delivery: {
      ...delivery,
      lineRanges: { [CHANGED.path]: [[LATE_LINE + 1, LATE_LINE + 1]] },
    },
  });

  // Assert
  assert.deepEqual(context.missingChangedPaths, [CHANGED.path]);
  assert.deepEqual(context.changedCode, [
    {
      path: CHANGED.path,
      state: "unavailable",
      reason: "changed hunk coordinates are outside the committed source",
    },
  ]);
});

test("when a quote matches the same line on both sides, the citation requires explicit state", async (t) => {
  // Arrange
  const f = await fixture(t);
  const current = await f.prepare({ reviewScope: "commit" });
  const shared = { ...CHANGED, quote: "export const value" };
  const finding = findingAt(shared, "The changed value is negative.");

  // Act
  const ambiguous = await evaluate(f, current, failure(current, [finding], [shared]));
  const confirmed = await evaluate(f, current, failure(current, [finding], [{ ...shared, state: "present" }]));

  // Assert
  assert.equal(ambiguous.status, "BLOCKED");
  assert.match(ambiguous.evidence, /requires state "present" or "deleted"/);
  assert.equal(confirmed.status, "FAIL", confirmed.evidence);
  assert.equal(confirmed.citations[0].reference, `${f.headCommit}:${CHANGED.path}`);
});

test("when binding guidance supports a hunk finding, it cannot become a finding target", async (t) => {
  // Arrange
  const f = await fixture(t);
  const guide = {
    path: "AGENTS.md",
    line: 1,
    quote: "Published exports must be nonnegative.",
  };
  await writeFile(join(f.root, guide.path), `${guide.quote}\n`);
  f.git("add", guide.path);
  f.git("commit", "--quiet", "-m", "add binding guidance");
  const prepared = await f.prepare({ reviewScope: "final" });
  const guideFinding = {
    ...findingAt(guide, "The standard is not met."),
    introducedBy: CHANGED.path,
    introducedByLine: CHANGED.line,
    regression: "The changed value violates the project rule.",
  };
  const hunkFinding = findingAt(CHANGED, "The changed value violates the project rule.");

  // Act
  const wrongTarget = await evaluate(f, prepared, failure(prepared, [guideFinding], [CHANGED, guide]));
  const supported = await evaluate(f, prepared, failure(prepared, [hunkFinding], [CHANGED, guide]));

  // Assert
  assert.equal(wrongTarget.status, "BLOCKED");
  assert.match(wrongTarget.evidence, /findings must cite a changed hunk: AGENTS\.md:1/);
  assert.equal(supported.status, "FAIL", supported.evidence);
  assert.deepEqual(supported.findings, [hunkFinding]);
});
