import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
  cliPath,
  createSemanticCliProject,
  policySource,
  semanticCliFixture,
} from "#root/test/semantic-cli-fixture.js";

const selectedPolicy = "src/policy.js";
const draftPolicy = [
  'import { checkPositive } from "../lib/check-positive.js";',
  'import { sample } from "../test-support/sample.js";',
  "export const checked = checkPositive(sample);",
].join("\n");
const productionSource = "lib/check-positive.js";
const productionLine = "  if (value <= 0) throw new RangeError();";
const fixtureSource = "test-support/sample.js";

async function fileSupportCliFixture(t, beforeReview) {
  const project = await createSemanticCliProject(t);
  const { root, run } = project;
  const git = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  const commit = (...args) =>
    git("-c", "user.name=Verifier Tests", "-c", "user.email=test@example.com", "commit", "--quiet", ...args);
  await mkdir(join(root, "lib"));
  await mkdir(join(root, "test-support"));
  await writeFile(
    join(root, productionSource),
    `export function checkPositive(value) {\n${productionLine}\n  return value;\n}\n`,
  );
  await writeFile(join(root, fixtureSource), "export const sample = 1;\n");
  git("add", "--", productionSource, fixtureSource);
  commit("-m", "record supporting files");
  const head = git("rev-parse", "HEAD");
  await writeFile(join(root, selectedPolicy), `${draftPolicy}\n`);
  await beforeReview?.(root, git);

  const prepared = run(["run", selectedPolicy, "--rule", "publisher:alignment", "--tier", "quality"]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const [result] = JSON.parse(prepared.stdout);
  assert.equal(result.status, "PENDING", result.evidence);
  return {
    ...project,
    commit,
    head,
    request: result.reviewRequest,
  };
}

test("when a file review lacks imported evidence, pinned ranges recover the verdict on the original draft", async (t) => {
  // Arrange
  const { run, request, head } = await fileSupportCliFixture(t);
  const blocked = run(
    ["evaluate", request.path, "--assessment", "-"],
    JSON.stringify({
      requestId: request.requestId,
      status: "BLOCKED",
      summary: "The imported guard and fixture need verification.",
      rationale: "The selected draft calls the guard with an imported fixture.",
    }),
  );
  assert.equal(JSON.parse(blocked.stdout)[0].status, "BLOCKED");
  assert.equal(request.scope.supportHeadCommit, head);

  // Act
  const renewed = run([
    "review",
    request.path,
    "--supporting-range",
    `${productionSource}#L2-L2`,
    "--supporting-range",
    `${fixtureSource}#L1-L1`,
  ]);

  // Assert
  assert.equal(renewed.status, 0, renewed.stdout || renewed.stderr);
  const [pending] = JSON.parse(renewed.stdout);
  assert.equal(pending.status, "PENDING");
  const next = pending.reviewRequest;
  assert.notEqual(next.requestId, request.requestId);
  assert.deepEqual(next.scope.changedPaths, [selectedPolicy]);
  assert.equal(Object.values(next.context.changedCode[0].content).join("\n"), `${draftPolicy}\n`);
  assert.deepEqual(
    next.context.targetedContext.map(({ path, reference, content }) => ({ path, reference, content })),
    [
      {
        path: productionSource,
        reference: `${head}:${productionSource}`,
        content: { 2: productionLine },
      },
      {
        path: fixtureSource,
        reference: `${head}:${fixtureSource}`,
        content: { 1: "export const sample = 1;" },
      },
    ],
  );

  const completed = run(
    ["evaluate", next.path, "--assessment", "-"],
    JSON.stringify({
      requestId: next.requestId,
      status: "PASS",
      summary: "The draft delegates validation to the imported guard.",
      rationale: "The pinned guard rejects non-positive values and the fixture supplies a positive value.",
      citations: [
        {
          path: selectedPolicy,
          line: 3,
          quote: "export const checked = checkPositive(sample);",
        },
        {
          path: productionSource,
          line: 2,
          quote: productionLine,
        },
        {
          path: fixtureSource,
          line: 1,
          quote: "export const sample = 1;",
        },
      ],
    }),
  );
  assert.equal(completed.status, 0, completed.stdout || completed.stderr);
  const [accepted] = JSON.parse(completed.stdout);
  assert.equal(accepted.status, "PASS");
  assert.deepEqual(accepted.citations[1], {
    path: productionSource,
    line: 2,
    quote: productionLine,
    reference: `${head}:${productionSource}`,
    source: "supporting-hunk",
  });
});

test("when a file review cites pinned imports, the imports cannot become finding targets", async (t) => {
  // Arrange
  const { run, request } = await fileSupportCliFixture(t);
  const renewal = run(["review", request.path, "--supporting-range", `${productionSource}#L2-L2`]);
  assert.equal(renewal.status, 0, renewal.stdout || renewal.stderr);
  const [{ reviewRequest }] = JSON.parse(renewal.stdout);

  // Act
  const completed = run(
    ["evaluate", reviewRequest.path, "--assessment", "-"],
    JSON.stringify({
      requestId: reviewRequest.requestId,
      status: "FAIL",
      summary: "The draft exposed a guard restriction.",
      rationale: "The selected draft calls the guard, and the guard rejects non-positive values.",
      citations: [
        {
          path: selectedPolicy,
          line: 3,
          quote: "export const checked = checkPositive(sample);",
        },
        {
          path: productionSource,
          line: 2,
          quote: productionLine,
        },
      ],
      findings: [
        {
          path: productionSource,
          summary: "The guard rejects a caller's input.",
          introducedBy: selectedPolicy,
          regression: "The edited caller exposed the old guard restriction.",
        },
      ],
    }),
  );

  // Assert
  const [rejected] = JSON.parse(completed.stdout);
  assert.equal(rejected.status, "BLOCKED");
  assert.match(rejected.evidence, /finding requires a captured source citation outside supporting ranges/);
});

test("when Git assumes a dirty import is unchanged, a file review still rejects the draft as pinned support", async (t) => {
  // Arrange
  const { root, run, request } = await fileSupportCliFixture(t, async (cwd, git) => {
    git("update-index", "--assume-unchanged", fixtureSource);
    await writeFile(join(cwd, fixtureSource), "export const sample = 0;\n");
  });

  // Act
  const refused = run(["review", request.path, "--supporting-range", `${fixtureSource}#L1-L1`]);

  // Assert
  const [blocked] = JSON.parse(refused.stdout);
  assert.equal(blocked.status, "BLOCKED");
  assert.match(blocked.evidence, /working file differs from the pinned head/);
  assert.ok(blocked.nextCheck.includes(request.requestId));

  const retried = run(["review", request.path, "--supporting-range", `${productionSource}#L2-L2`]);
  assert.equal(retried.status, 0, retried.stdout || retried.stderr);
  const [{ reviewRequest }] = JSON.parse(retried.stdout);

  await writeFile(join(root, productionSource), "export const checkPositive = value => value;\n");
  const stale = run(["review", reviewRequest.path]);
  const [rejected] = JSON.parse(stale.stdout);
  assert.equal(rejected.status, "BLOCKED");
  assert.match(rejected.evidence, /working file differs from the pinned head/);
});

test("when HEAD moves, a file review cannot renew support even if the selected file is unchanged", async (t) => {
  // Arrange
  const { run, commit, request } = await fileSupportCliFixture(t);
  commit("--allow-empty", "-m", "advance HEAD without changing files");

  // Act
  const stale = run(["review", request.path, "--supporting-range", `${fixtureSource}#L1-L1`]);

  // Assert
  const [blocked] = JSON.parse(stale.stdout);
  assert.equal(blocked.status, "BLOCKED");
  assert.match(blocked.evidence, /Git HEAD no longer matches the file review's pinned revision/);
});

test("when support is untracked or outside the project, a file review cannot retrieve it", async (t) => {
  // Arrange
  const { run, request } = await fileSupportCliFixture(t, (root) =>
    writeFile(join(root, "untracked.js"), "export const unavailable = true;\n"),
  );

  // Act
  const search = run(["review", request.path, "--find-support", "const unavailable"]);
  const untracked = run(["review", request.path, "--supporting-range", "untracked.js#L1-L1"]);
  const outside = run(["review", request.path, "--supporting-range", "../outside.js#L1-L1"]);

  // Assert
  const [unavailable] = JSON.parse(search.stdout);
  assert.equal(unavailable.status, "BLOCKED");
  assert.match(unavailable.evidence, /No tracked path or text matched/);
  const [missing] = JSON.parse(untracked.stdout);
  assert.equal(missing.status, "BLOCKED");
  assert.match(missing.evidence, /path is not tracked at the pinned head/);
  const [traversal] = JSON.parse(outside.stdout);
  assert.equal(traversal.status, "BLOCKED");
  assert.match(traversal.evidence, /must stay inside the project/);
});

async function cacheSnapshot(directory) {
  const paths = await readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  const snapshot = {};
  for (const entry of paths) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    snapshot[path] = await readFile(path, "utf8");
  }
  return snapshot;
}

test("when a run overrides a saved tier, the next run still uses the saved tier", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t);
  const command = ["run", "src/policy.js", "--rule", "publisher:alignment"];
  assert.equal(run(["tier", "budget"]).status, 0);

  // Act
  const before = run(command);
  const override = run([...command, "--tier", "quality"]);
  const after = run(command);

  // Assert
  assert.equal(JSON.parse(before.stdout)[0].status, "SUPPRESSED");
  const [quality] = JSON.parse(override.stdout);
  assert.equal(quality.status, "PENDING");
  assert.equal(quality.reviewRequest.scope.maxSourceBytes, 64_000);
  assert.equal(JSON.parse(after.stdout)[0].status, "SUPPRESSED");
  assert.equal(run(["tier", "balanced"]).status, 0);
  assert.equal(JSON.parse(run(command).stdout)[0].status, "SUPPRESSED");
  assert.equal(run(["tier", "quality"]).status, 0);
  assert.equal(JSON.parse(run(command).stdout)[0].status, "PENDING");
});

test("when a manual text run prepares one semantic check, opens the evidence page instead of the summary", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t);

  // Act
  const pending = run([
    "run",
    "src/policy.js",
    "--rule",
    "publisher:alignment",
    "--tier",
    "quality",
    "--reporter",
    "text",
  ]);

  // Assert
  assert.equal(pending.status, 0);
  assert.match(pending.stdout, /^Semantic review page\nReview state: PENDING\n/);
  assert.match(pending.stdout, /Request ID: [a-f0-9-]+\nPage index: 0 of 1/);
  assert.match(pending.stdout, /Next command: .* evaluate /);
  assert.doesNotMatch(pending.stdout, /Verifier · Manual run|Check details/);
});

test("when a semantic rule has no cost, only Quality prepares a request", async (t) => {
  // Arrange
  const { run, cacheDirectory } = await createSemanticCliProject(t, { cost: undefined });
  await mkdir(cacheDirectory, { mode: 0o700 });
  const id = "publisher:alignment";
  const command = ["run", "src/policy.js", "--rule", id];

  // Act
  const budget = run([...command, "--tier", "budget"]);
  const balanced = run([...command, "--tier", "balanced"]);
  const beforeQuality = await readdir(cacheDirectory);
  const quality = run([...command, "--tier", "quality"]);

  // Assert
  assert.equal(JSON.parse(budget.stdout)[0].status, "SUPPRESSED");
  assert.equal(JSON.parse(balanced.stdout)[0].status, "SUPPRESSED");
  assert.deepEqual(beforeQuality, []);
  const [result] = JSON.parse(quality.stdout);
  assert.equal(result.status, "PENDING");
  const request = JSON.parse(await readFile(result.reviewRequest.path, "utf8"));
  assert.equal(request.payload.check.id, id);
});

for (const [selection, args] of [
  ["quality", ["run", "src/policy.js", "--rule", "publisher:alignment", "--tier", "quality"]],
  ["automatic", ["automatic", "src/policy.js"]],
]) {
  test(`when selection is ${selection}, a legacy numeric cost still permits preparation`, async (t) => {
    // Arrange
    const { run } = await createSemanticCliProject(t, { cost: 1 });

    // Act
    const [result] = JSON.parse(run(args).stdout);

    // Assert
    assert.equal(result.id, "publisher:alignment");
    assert.equal(result.status, "PENDING");
  });
}

test("when a rule has a legacy numeric cost, Balanced skips it", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t, { cost: 1 });

  // Act
  const result = run(["run", "src/policy.js", "--rule", "publisher:alignment", "--tier", "balanced"]);

  // Assert
  assert.equal(JSON.parse(result.stdout)[0].status, "SUPPRESSED");
});

test("when Budget matches a tiny-capable rule, it prepares evidence for the selected file only", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t, { cost: "low" });

  // Act
  const result = run(["run", "src/policy.js", "--tier", "budget"]);

  // Assert
  const [review] = JSON.parse(result.stdout);
  assert.equal(review.status, "PENDING", result.stdout);
  assert.deepEqual(review.scope.changedPaths, ["src/policy.js"]);
});

const repositoryRun = ["run", "--repo", "--rule", "publisher:alignment", "--tier", "quality"];

function repositoryReviews(run, ...options) {
  const prepared = run([...repositoryRun, ...options]);
  assert.equal(prepared.status, 0, prepared.stdout || prepared.stderr);
  return new Map(JSON.parse(prepared.stdout).map((result) => [result.collection.paths[0], result]));
}

function passRepositoryPolicy(run, request) {
  const evaluated = run(
    ["evaluate", request.path, "--assessment", "-"],
    JSON.stringify({
      requestId: request.requestId,
      status: "PASS",
      summary: "The guard rejects non-positive inputs.",
      rationale: "The function throws before returning a non-positive input.",
      citations: [
        {
          path: "src/policy.js",
          line: 1,
          quote: policySource.trim(),
        },
      ],
    }),
  );
  assert.equal(evaluated.status, 0, evaluated.stdout || evaluated.stderr);
  assert.equal(JSON.parse(evaluated.stdout)[0].status, "PASS");
}

test("when a later file changes an earlier pending source, the report withdraws its stale handle", async (t) => {
  // Arrange
  const { root, cacheDirectory } = await createSemanticCliProject(t);
  const script = `
    import { writeFileSync } from "node:fs";
    import { collectionPlan } from "#root/omp-plugin/collection-plan.js";
    import { runCollection } from "#root/omp-plugin/collection-run.js";
    const selection = { cwd: process.env.PROJECT, repo: true, tier: "quality", rule: "publisher:alignment",
      packageDirectory: process.env.PROJECT + "/plugins/node_modules" };
    const progress = { start() {}, finish() {}, result() {}, step({ index }) {
      if (index === 2) writeFileSync(selection.cwd + "/src/first.js", "export const first = false;\\n");
    }};
    console.log(JSON.stringify(await runCollection(await collectionPlan(selection), selection, selection, progress)));
  `;

  // Act
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: new URL("../", import.meta.url),
    env: { ...process.env, PROJECT: root, OMP_VERIFIER_SEMANTIC_CACHE: cacheDirectory },
  });

  // Assert
  const [first, policy] = JSON.parse(output);
  assert.equal(first.status, "BLOCKED");
  assert.match(first.evidence, /captured source or project context changed/);
  assert.equal(first.reviewRequest, undefined);
  assert.equal(policy.status, "PENDING");
});

test("when one file is assessed, sibling and ordinary requests remain independently reviewable", async (t) => {
  // Arrange
  const { run, request: ordinary } = await semanticCliFixture(t);
  const prepared = repositoryReviews(run);
  const policy = prepared.get("src/policy.js").reviewRequest;
  const first = prepared.get("src/first.js").reviewRequest;

  // Act
  passRepositoryPolicy(run, policy);
  const reviewed = run(["review", first.path]);
  const diagnostics = run(["diagnostics", first.path]);
  const ordinaryReview = run(["review", ordinary.path]);

  // Assert
  assert.equal(reviewed.status, 0, reviewed.stdout || reviewed.stderr);
  const [pending] = JSON.parse(reviewed.stdout);
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.reviewRequest.requestId, first.requestId);
  assert.deepEqual(pending.reviewRequest.scope.changedPaths, ["src/first.js"]);
  assert.equal(diagnostics.status, 0, diagnostics.stdout || diagnostics.stderr);
  assert.equal(JSON.parse(diagnostics.stdout).currentId, first.requestId);
  assert.equal(ordinaryReview.status, 0, ordinaryReview.stdout || ordinaryReview.stderr);
  assert.equal(JSON.parse(ordinaryReview.stdout)[0].reviewRequest.requestId, ordinary.requestId);
});

test("when a review gains context, the next repository run reuses its renewed verdict", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t);
  const policy = repositoryReviews(run).get("src/policy.js").reviewRequest;
  const renewed = run(["review", policy.path, "--context", "src/second.js"]);
  assert.equal(renewed.status, 0, renewed.stdout || renewed.stderr);
  const [review] = JSON.parse(renewed.stdout);
  assert.notEqual(review.reviewRequest.requestId, policy.requestId);
  passRepositoryPolicy(run, review.reviewRequest);

  // Act
  const retained = repositoryReviews(run).get("src/policy.js");

  // Assert
  assert.equal(retained.status, "PASS");
  assert.equal(retained.evaluation.requestId, review.reviewRequest.requestId);
  assert.equal(retained.evaluation.reused, true);
});

test("when source changes, a repository run replaces the earlier verdict", async (t) => {
  // Arrange
  const { root, run } = await createSemanticCliProject(t);
  const policy = repositoryReviews(run).get("src/policy.js").reviewRequest;
  passRepositoryPolicy(run, policy);
  await writeFile(join(root, "src/policy.js"), policySource.replace("<= 0", "< 0"));

  // Act
  const updated = repositoryReviews(run).get("src/policy.js");

  // Assert
  assert.equal(updated.status, "PENDING");
  assert.notEqual(updated.reviewRequest.requestId, policy.requestId);
});

test("when a repository run starts fresh, it replaces completed and pending requests", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t);
  const prepared = repositoryReviews(run);
  const policy = prepared.get("src/policy.js").reviewRequest;
  const first = prepared.get("src/first.js").reviewRequest;
  passRepositoryPolicy(run, policy);

  // Act
  const fresh = repositoryReviews(run, "--fresh");

  // Assert
  assert.equal(fresh.get("src/policy.js").status, "PENDING");
  assert.notEqual(fresh.get("src/policy.js").reviewRequest.requestId, policy.requestId);
  assert.notEqual(fresh.get("src/first.js").reviewRequest.requestId, first.requestId);
});

test("when a blocked file is retried, its pending sibling keeps the original request", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t);
  const prepared = repositoryReviews(run);
  const policy = prepared.get("src/policy.js").reviewRequest;
  const first = prepared.get("src/first.js").reviewRequest;
  const evaluated = run(
    ["evaluate", policy.path, "--assessment", "-"],
    JSON.stringify({
      requestId: policy.requestId,
      status: "BLOCKED",
      summary: "The validation context is incomplete.",
      rationale: "The request does not include the calling contract.",
    }),
  );
  assert.equal(JSON.parse(evaluated.stdout)[0].status, "BLOCKED");

  // Act
  const retried = repositoryReviews(run);

  // Assert
  assert.equal(retried.get("src/policy.js").status, "PENDING");
  assert.notEqual(retried.get("src/policy.js").reviewRequest.requestId, policy.requestId);
  assert.equal(retried.get("src/first.js").reviewRequest.requestId, first.requestId);
});

test("when a local commit needs a reviewer, it reaches model selection without a PR", async (t) => {
  // Arrange
  const { root, run } = await createSemanticCliProject(t);
  const tools = join(root, "tools");
  await mkdir(tools);
  await writeFile(join(tools, "omp"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });

  // Act
  const reviewed = run(
    ["run", "latest", "--rule", "publisher:alignment", "--tier", "quality", "--model", "provider/reviewer"],
    undefined,
    {
      PATH: `${tools}:${process.env.PATH}`,
    },
  );

  // Assert
  const [result] = JSON.parse(reviewed.stdout);
  assert.equal(result.status, "ERROR");
  assert.equal(result.summary, "One-shot reviewer did not complete", result.evidence);
});

test("when Git cannot read a committed blob that exists, capture reports a safe error and a new run retries", async (t) => {
  // Arrange
  const files = {
    "src/first.js": "export const first = true;\n",
    [selectedPolicy]: policySource,
    "src/second.js": "export const second = true;\n",
  };
  const { root, run } = await createSemanticCliProject(t, { files });
  const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  const tools = join(root, ".git", "tools");
  await mkdir(tools);
  await writeFile(
    join(tools, "git"),
    `#!/bin/sh
if [ "$GIT_NO_LAZY_FETCH" = 1 ] && [ "$1" = cat-file ] && [ "$2" = blob ]; then
  echo PRIVATE_GIT_FAILURE >&2
  exit 42
fi
exec "${git}" "$@"
`,
    { mode: 0o700 },
  );
  const args = ["run", "latest", "--rule", "publisher:alignment", "--tier", "quality"];
  const env = { OMP_VERIFIER_SEMANTIC_CACHE: join(root, ".git", "private-cache") };

  // Act
  const failed = run(args, undefined, { ...env, PATH: `${tools}:${process.env.PATH}` });
  const retried = run(args, undefined, env);

  // Assert
  assert.equal(failed.status, 1, failed.stderr);
  const [error] = JSON.parse(failed.stdout);
  assert.equal(error.status, "ERROR", `${error.summary}: ${error.evidence ?? ""}`);
  assert.match(error.summary, /capture committed source blob/);
  assert.match(error.nextCheck, /retry with the same complete scope/);
  assert.doesNotMatch(failed.stdout + failed.stderr, /PRIVATE_GIT_FAILURE/);
  const [pending] = JSON.parse(retried.stdout);
  assert.equal(pending.status, "PENDING", pending.summary);
  assert.deepEqual(
    new Set(pending.reviewRequest.scope.changedPaths),
    new Set(["src/first.js", selectedPolicy, "src/second.js"]),
  );
  assert.deepEqual(pending.reviewRequest.missingContext, []);
  const sources = Object.fromEntries(
    pending.reviewRequest.context.changedCode.map(({ path, content }) => [path, content]),
  );
  assert.deepEqual(sources, {
    "src/first.js": "export const first = true;",
    [selectedPolicy]: policySource.trim(),
    "src/second.js": "export const second = true;",
  });
});

async function multipleReviewProject(t, names) {
  const project = await createSemanticCliProject(t);
  const { root } = project;
  const manifestPath = join(root, "plugins/node_modules/publisher/package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const [rule] = manifest.omp.verifications;
  for (const name of names) {
    const id = `publisher:${name}`;
    const contract = JSON.parse(await readFile(join(root, "plugins/node_modules/publisher/alignment.json"), "utf8"));
    await writeFile(
      join(root, `plugins/node_modules/publisher/${name}.json`),
      JSON.stringify({ ...contract, standardId: id }),
    );
    manifest.omp.verifications.push({ ...rule, id, contract: `./${name}.json` });
  }
  await writeFile(manifestPath, JSON.stringify(manifest));
  return project;
}

test("when the live head changes before delivery, progress withdraws provisional passes and JSON blocks both checks", async (t) => {
  // Arrange
  const { root, run } = await multipleReviewProject(t, ["second"]);
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const base = git("rev-parse", "HEAD");
  git("remote", "add", "origin", "https://github.com/upstream/project.git");
  await writeFile(join(root, "src/policy.js"), `// Guard the input.\n${policySource}`);
  git("-c", "user.name=Verifier Tests", "-c", "user.email=test@example.com", "commit", "-qam", "guard");
  const head = git("rev-parse", "HEAD");
  const args = ["automatic", "--base", base];
  const prepared = run(args);
  for (const { reviewRequest } of JSON.parse(prepared.stdout)) {
    const verdict = run(
      ["evaluate", reviewRequest.path, "--assessment", "-"],
      JSON.stringify({
        requestId: reviewRequest.requestId,
        status: "PASS",
        summary: "The guard still rejects non-positive inputs.",
        rationale: "The added comment documents the existing guard.",
        citations: [{ path: "src/policy.js", line: 1, quote: "// Guard the input." }],
      }),
    );
    assert.equal(verdict.status, 0, verdict.stdout);
  }
  const url = "https://github.com/upstream/project/pull/42";
  const response = (sha) =>
    JSON.stringify({
      number: 42,
      html_url: url,
      state: "open",
      base: { ref: "main", sha: base, repo: { full_name: "upstream/project" } },
      head: { sha },
    });
  // Both initial reads see the reviewed head. Every subsequent read sees the replacement.
  await writeFile(
    join(root, "gh"),
    `#!/bin/sh
if mkdir first 2>/dev/null || mkdir second 2>/dev/null; then
  echo '${response(head)}'
else
  echo '${response(base)}'
fi
`,
    { mode: 0o755 },
  );

  // Act
  const report = run(
    [...args, "--progress", "--model", "fixture/review", "--pull-request", url, "--target-branch", "main"],
    undefined,
    { PATH: `${root}:${process.env.PATH}` },
  );

  // Assert
  assert.equal(report.status, 1, report.stderr);
  assert.deepEqual(
    JSON.parse(report.stdout).map((row) => row.status),
    ["BLOCKED", "BLOCKED"],
  );
  for (const id of ["publisher:alignment", "publisher:second"]) {
    assert.match(
      report.stderr,
      new RegExp(`Provisional PASS ${id}[\\s\\S]+BLOCKED ${id} · provisional PASS withdrawn`),
    );
  }
});

test("when independent reviewers overlap, a failed worker frees one slot and preserves report order", async (t) => {
  // Arrange
  const { root, run } = await multipleReviewProject(t, ["second", "third"]);
  await writeFile(
    join(root, "omp"),
    `#!/bin/sh
case "$(basename "$OMP_VERIFIER_ONE_SHOT_REQUEST")" in
  ${Buffer.from("publisher:alignment").toString("base64url")}.*) touch first; peer=third ;;
  ${Buffer.from("publisher:second").toString("base64url")}.*) touch second; peer=first ;;
  *) touch third; peer=second ;;
esac
for i in $(seq 1 200); do
  if test -f "$peer"; then exit 1; fi
  sleep .01
done
touch stalled
exit 1
`,
    { mode: 0o755 },
  );

  // Act
  const result = run(["automatic", "src/policy.js", "--model", "fixture/reviewer", "--progress"], undefined, {
    PATH: `${root}:${process.env.PATH}`,
  });

  // Assert
  assert.equal(result.status, 1, result.stderr);
  assert.equal((await readdir(root)).includes("stalled"), false);
  assert.match(result.stderr, /ERROR publisher:second [^\n]*\n.*RUN publisher:third/);
  assert.deepEqual(
    JSON.parse(result.stdout).map(({ id, status }) => [id, status]),
    [
      ["publisher:alignment", "ERROR"],
      ["publisher:second", "ERROR"],
      ["publisher:third", "ERROR"],
    ],
  );
});

test("when a reviewer exits without a verdict, progress reports the execution error after preparation", async (t) => {
  // Arrange
  const { root, run } = await createSemanticCliProject(t);
  await writeFile(join(root, "omp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env = { PATH: `${root}:${process.env.PATH}` };
  const args = ["automatic", "src/policy.js", "--model", "fixture/reviewer"];

  // Act
  const visible = run([...args, "--progress"], undefined, env);
  const quiet = run(args, undefined, env);

  // Assert
  assert.equal(visible.status, 1, visible.stderr);
  assert.equal(JSON.parse(visible.stdout)[0].status, "ERROR");
  assert.match(visible.stderr, /returned PENDING[\s\S]+RUN publisher:alignment · \d+s · 0 waiting/);
  assert.match(visible.stderr, /ERROR publisher:alignment .*ms review; \d+ ms run elapsed.*did not complete/);
  assert.equal(visible.stderr.includes("\x1b"), false);
  assert.equal(quiet.stderr, "");
  assert.equal(JSON.parse(quiet.stdout)[0].status, "ERROR");
});

test("when a draft uses the default tier, it runs bounded checks and prepares matching low-cost review", async (t) => {
  // Arrange
  const { root, run } = await createSemanticCliProject(t, {
    cost: "low",
    executableChecks: [
      { name: "medium", cost: "medium", timeoutMs: 120_000 },
      { name: "unlabeled" },
      { name: "expensive", cost: "high" },
      { name: "slow", cost: "low", timeoutMs: 120_001 },
    ],
  });
  await writeFile(join(root, "src/policy.js"), policySource.replace("<= 0", "< 0"));

  // Act
  const balanced = run(["run"]);

  // Assert
  assert.equal(balanced.status, 1, balanced.stderr);
  const results = JSON.parse(balanced.stdout);
  for (const name of ["medium", "unlabeled", "expensive"]) {
    const result = results.find(({ id }) => id === `publisher:${name}`);
    assert.deepEqual([result.status, result.evidence], ["FAIL", "src/policy.js"]);
  }
  const review = results.find(({ id }) => id === "publisher:alignment");
  assert.equal(review.status, "PENDING");
  assert.deepEqual(review.reviewRequest.scope.changedPaths, ["src/policy.js"]);
  const slow = results.find(({ id }) => id === "publisher:slow");
  assert.equal(slow.status, "BLOCKED");
  assert.match(slow.evidence, /timeoutMs must be an integer between 1 and 120000/);
});

test("when Budget names a stronger model, medium rules still require Balanced", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t, { cost: "medium", executableChecks: [{ name: "script" }] });
  const command = ["run", "src/policy.js"];

  // Act
  const budget = run([...command, "--tier", "budget", "--model", "advisor"]);
  const balanced = run([...command, "--tier", "balanced"]);

  // Assert
  const results = JSON.parse(budget.stdout);
  assert.equal(results.find(({ id }) => id === "publisher:alignment").status, "SUPPRESSED");
  assert.equal(results.find(({ id }) => id === "publisher:script").evidence, "src/policy.js");
  assert.equal(JSON.parse(balanced.stdout).find(({ id }) => id === "publisher:alignment").status, "PENDING");
});

test("when review inputs conflict or flags are irrelevant, request state does not advance", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t);
  const before = await cacheSnapshot(fixture.cacheDirectory);
  const requestPath = fixture.request.path;
  const reviewArguments = [
    ["--page", "0"],
    ["--continue", "--batch", "0"],
    ["--continue", "--page", "1", "--reporter", "text"],
    ["--page", "-1", "--reporter", "text"],
    ["--batch", "1.5"],
    ["--max-context-paths", "29"],
    ["--max-context-paths", "257"],
  ];
  for (const flag of ["--context", "--caller-context", "--external-context", "--remove-context"]) {
    reviewArguments.push(["--page", "1", "--reporter", "text", flag, "src/first.js"]);
  }
  reviewArguments.push(["--page", "1", "--reporter", "text", "--max-context-paths", "30"]);
  const resumeConflicts = [
    ["--page", "0"],
    ["--batch", "0"],
    ["--continue"],
    ["--context", "src/first.js"],
    ["--caller-context", "src/first.js"],
    ["--external-context", "src/first.js"],
    ["--remove-context", "src/first.js"],
    ["--max-context-paths", "31"],
  ];
  for (const args of resumeConflicts) {
    reviewArguments.push(["--resume", "--reporter", "text", ...args]);
  }
  reviewArguments.push(["--resume"], ["--resume", "--reporter", "json"]);
  const rejectedCommands = reviewArguments.map((args) => ["review", requestPath, ...args]);
  rejectedCommands.push(
    ["evaluate", requestPath, "--assessment", "-", "--context", "src/first.js"],
    ["evaluate", requestPath, "--assessment", "-", "--continue"],
    ["evaluate", requestPath, "--assessment", "-", "--resume"],
    ["diagnostics", requestPath, "--resume"],
    ["diagnostics", requestPath, "--batch", "0"],
  );

  // Act / Assert
  for (const args of rejectedCommands) {
    const rejected = fixture.run(args, "not assessment JSON");
    assert.equal(rejected.status, 2, `${args.join(" ")}\n${rejected.stderr}`);
    assert.equal(rejected.stdout, "");
    assert.notEqual(rejected.stderr, "");
    const after = await cacheSnapshot(fixture.cacheDirectory);
    assert.deepEqual(after, before);
  }
});

test("when a bound reviewer attempts continuation renewal, the original request remains current", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t);
  const before = await cacheSnapshot(fixture.cacheDirectory);

  // Act
  const result = spawnSync(process.execPath, [cliPath, "review", fixture.request.path, "--continue"], {
    cwd: fixture.root,
    env: {
      ...process.env,
      OMP_VERIFIER_ONE_SHOT_REQUEST: fixture.request.path,
      OMP_VERIFIER_SEMANTIC_CACHE: fixture.cacheDirectory,
    },
    encoding: "utf8",
  });

  // Assert
  assert.equal(result.status, 2);
  assert.match(result.stderr, /handed-off request/);
  assert.deepEqual(await cacheSnapshot(fixture.cacheDirectory), before);
});

test("when context options repeat, both selectors and citation coordinates survive review", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t);
  const selectors = ["src/first.js", "src/second.js"];

  // Act
  const reviewed = fixture.run(["review", fixture.request.path, "--context", selectors[0], "--context", selectors[1]]);

  // Assert
  assert.equal(reviewed.status, 0, reviewed.stderr);
  const result = JSON.parse(reviewed.stdout)[0];
  assert.deepEqual(result.reviewRequest.scope.contextPaths, selectors);
  assert.notEqual(result.reviewRequest.requestId, fixture.request.requestId);
  const changedCode = result.reviewRequest.context.changedCode.find((record) => record.path === "src/policy.js");
  assert.equal(changedCode.content[1], policySource.trim());
});

test("when an assessment arrives on stdin, completion retains JSON and failure-only text behavior", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t);
  const quote = policySource.trim();
  const assessment = {
    requestId: fixture.request.requestId,
    status: "PASS",
    summary: "The positive function rejects non-positive inputs.",
    rationale: "The value <= 0 guard throws before returning the input.",
    citations: [
      {
        path: "src/policy.js",
        line: 1,
        quote,
      },
    ],
  };
  const assessmentInput = JSON.stringify(assessment);

  // Act
  const completed = fixture.run(["evaluate", fixture.request.path, "--assessment", "-"], assessmentInput);
  const replay = fixture.run(
    ["evaluate", fixture.request.path, "--assessment", "-", "--reporter", "text", "--failures-only"],
    assessmentInput,
  );
  const diagnostics = fixture.run(["diagnostics", fixture.request.path, "--reporter", "json"]);

  // Assert
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(JSON.parse(completed.stdout)[0].status, "PASS");
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(replay.stdout, "");
  assert.equal(diagnostics.status, 0, diagnostics.stderr);
  assert.deepEqual(JSON.parse(diagnostics.stdout).settlement.scope, {
    mode: "changed-files",
    reviewScope: null,
    headCommit: null,
    baseCommit: null,
    comparisonCommit: null,
  });
});

test("when a review is prepared afresh, only its own request reports the final verdict and reviewed scope", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t);
  const git = (...args) => execFileSync("git", ["-C", fixture.root, ...args], { encoding: "utf8" }).trim();
  const commit = (...args) => git("-c", "user.name=Verifier Tests", "-c", "user.email=test@example.com", ...args);
  const comparisonCommit = git("rev-parse", "HEAD");
  const baseCommit = commit("commit-tree", "HEAD^{tree}", "-p", comparisonCommit, "-m", "target advanced");
  const quote = policySource.trim().replaceAll("value", "input");
  await writeFile(join(fixture.root, "src/policy.js"), `${quote}\n`);
  git("add", "src/policy.js");
  commit("commit", "--quiet", "-m", "reviewed change");
  const headCommit = git("rev-parse", "HEAD");
  const prepared = fixture.run(["automatic", "--base", baseCommit, "--final-review"]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const renewedRequest = JSON.parse(prepared.stdout)[0].reviewRequest;
  const pending = fixture.run(["diagnostics", fixture.request.path, "--reporter", "json"]);
  assert.equal(pending.status, 0, pending.stderr);
  const pendingDiagnostics = JSON.parse(pending.stdout);
  assert.equal(pendingDiagnostics.status, "UNKNOWN");
  assert.equal(pendingDiagnostics.currentId, null);
  assert.equal(pendingDiagnostics.settlement, null);
  const pendingText = fixture.run(["diagnostics", renewedRequest.path, "--reporter", "text"]);
  assert.equal(pendingText.status, 0, pendingText.stderr);
  assert.match(pendingText.stdout, /No retained verdict; freshness not checked/);
  assert.match(pendingText.stdout, /Prepared scope: cumulative final review/);
  assert.ok(pendingText.stdout.includes(`Head: ${headCommit}`));
  assert.ok(pendingText.stdout.includes(`Current request: ${renewedRequest.requestId}`));
  assert.match(pendingText.stdout, /Pickup: unconfirmed/);
  assert.match(pendingText.stdout, /pages delivered · last operation \d{4}-\d\d-\d\dT/);
  const review = fixture.run(["review", renewedRequest.path, "--resume", "--reporter", "text"]);
  assert.equal(review.status, 0, review.stderr);

  const assessmentStartedAt = Date.now();
  const completed = fixture.run(
    ["evaluate", renewedRequest.path, "--assessment", "-"],
    JSON.stringify({
      requestId: renewedRequest.requestId,
      status: "PASS",
      summary: "The positive function rejects non-positive inputs.",
      rationale: "The input <= 0 guard throws before returning the input.",
      citations: [{ path: "src/policy.js", line: 1, quote }],
    }),
  );
  const assessmentReturnedAt = Date.now();
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(JSON.parse(completed.stdout)[0].status, "PASS");
  commit("commit", "--quiet", "--allow-empty", "-m", "new head after review");
  const before = await cacheSnapshot(fixture.cacheDirectory);

  // Act / Assert
  for (const request of [fixture.request, renewedRequest]) {
    const observed = fixture.run(["diagnostics", request.path, "--reporter", "json"]);
    assert.equal(observed.status, 0, observed.stderr);
    const diagnostics = JSON.parse(observed.stdout);
    assert.equal(diagnostics.requestedId, request.requestId);
    if (request === fixture.request) {
      assert.equal(diagnostics.status, "UNKNOWN");
      assert.equal(diagnostics.currentId, null);
      assert.equal(diagnostics.settlement, null);
      continue;
    }
    assert.equal(diagnostics.currentId, renewedRequest.requestId);
    assert.equal(diagnostics.superseded, false);
    assert.equal(diagnostics.status, "PASS");
    assert.equal(diagnostics.nextAction, null);
    assert.equal(diagnostics.freshness, "not-checked");
    assert.equal(Object.hasOwn(diagnostics, "checkLabel"), false);
    const { completedAt, scope } = diagnostics.settlement;
    assert.match(completedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.ok(
      Date.parse(completedAt) >= assessmentStartedAt && Date.parse(completedAt) <= assessmentReturnedAt,
      completedAt,
    );
    assert.deepEqual(scope, { mode: "changed-lines", reviewScope: "final", headCommit, baseCommit, comparisonCommit });
    assert.doesNotMatch(observed.stdout, /src\/policy|positive function/);
    assert.deepEqual(diagnostics.lineage.current.scope, scope);
    assert.equal(diagnostics.lineage.current.reason, "fresh-preparation");
    assert.equal(diagnostics.lineage.current.previousRequestId, null);
    assert.deepEqual(diagnostics.lineage.predecessors, []);
  }

  const unmatched = fixture.run(["diagnostics", fixture.request.path, "--reporter", "text"]);
  assert.equal(unmatched.status, 0, unmatched.stderr);
  assert.match(unmatched.stdout, /UNKNOWN/);
  assert.ok(unmatched.stdout.includes(`No matching review for requested ID: ${fixture.request.requestId}`));
  assert.ok(!unmatched.stdout.includes(renewedRequest.requestId));

  const settled = fixture.run(["diagnostics", renewedRequest.path, "--reporter", "text"]);
  assert.equal(settled.status, 0, settled.stderr);
  assert.equal(
    settled.stdout,
    [
      "Positive Validation — PASS (publisher:alignment)",
      "  Retained verdict; freshness not checked",
      "  Scope: cumulative final review",
      `  Head: ${headCommit}`,
      `  Base: ${baseCommit}`,
      `  Comparison: ${comparisonCommit}`,
      `  Current request: ${renewedRequest.requestId}`,
      "",
    ].join("\n"),
  );

  assert.deepEqual(await cacheSnapshot(fixture.cacheDirectory), before);
});

test("when a tip review is blocked, diagnostics report its retained verdict without failing the read", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t);
  const git = (...args) => execFileSync("git", ["-C", fixture.root, ...args], { encoding: "utf8" }).trim();
  const baseCommit = git("rev-parse", "HEAD");
  await writeFile(join(fixture.root, "src/policy.js"), policySource.replaceAll("value", "input"));
  git("add", "src/policy.js");
  git("-c", "user.name=Verifier Tests", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "reviewed tip");
  const headCommit = git("rev-parse", "HEAD");
  const prepared = fixture.run(["automatic", "--base", baseCommit]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const request = JSON.parse(prepared.stdout)[0].reviewRequest;
  const review = fixture.run(["review", request.path, "--resume", "--reporter", "text"]);
  assert.equal(review.status, 0, review.stderr);
  const completed = fixture.run(
    ["evaluate", request.path, "--assessment", "-"],
    JSON.stringify({
      requestId: request.requestId,
      status: "BLOCKED",
      summary: "Runtime evidence is unavailable.",
      rationale: "The required service did not respond.",
    }),
  );
  assert.equal(completed.status, 1, completed.stderr);
  assert.equal(JSON.parse(completed.stdout)[0].status, "BLOCKED");

  // Act
  const observed = fixture.run(["diagnostics", request.path, "--reporter", "text"]);

  // Assert
  assert.equal(observed.status, 0, observed.stderr);
  assert.equal(
    observed.stdout,
    [
      "Positive Validation — BLOCKED (publisher:alignment)",
      "  Retained verdict; freshness not checked",
      "  Scope: tip review",
      `  Head: ${headCommit}`,
      `  Base: ${baseCommit}`,
      `  Comparison: ${baseCommit}`,
      `  Current request: ${request.requestId}`,
      "",
    ].join("\n"),
  );
});

test("when a paged review renews twice, either handle exposes separate source-free delivery costs", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t, {
    source: policySource + "// PRIVATE_SOURCE_MARKER\n".repeat(1_300),
  });
  const { path: firstPath, requestId: firstId } = fixture.request;
  const firstPage = fixture.run(["review", firstPath, "--page", "0", "--reporter", "text"]);
  const repeatedPage = fixture.run(["review", firstPath, "--page", "0", "--reporter", "text"]);
  const firstTiming = JSON.parse(fixture.run(["diagnostics", firstPath]).stdout).timing;
  const enriched = fixture.run(["review", firstPath, "--context", "src/first.js#L1-L1"]);
  assert.equal(enriched.status, 0, enriched.stderr);
  const { path: secondPath, requestId: secondId } = JSON.parse(enriched.stdout)[0].reviewRequest;
  const secondPage = fixture.run(["review", secondPath, "--page", "1", "--reporter", "text"]);
  const secondTiming = JSON.parse(fixture.run(["diagnostics", secondPath]).stdout).timing;
  const renewed = fixture.run(["review", secondPath, "--context", "src/second.js#L1-L1"]);
  assert.equal(renewed.status, 0, renewed.stderr);
  const { path: thirdPath, requestId: thirdId } = JSON.parse(renewed.stdout)[0].reviewRequest;
  const thirdPage = fixture.run(["review", thirdPath, "--page", "0", "--reporter", "text"]);
  const thirdRepeated = fixture.run(["review", thirdPath, "--page", "0", "--reporter", "text"]);
  const pageCount = ({ stdout }) => Number(stdout.match(/^Page index: \d+ of (\d+)/m)[1]);
  const payloadBytes = ({ stdout }) => Number(stdout.match(/^Bytes: \d+-\d+ of (\d+)/m)[1]);
  assert.equal(firstPage.status, 0, firstPage.stderr);
  assert.equal(firstPage.stdout, repeatedPage.stdout);
  assert.match(secondPage.stdout, /^Page index: 1 of /m);
  assert.equal(thirdPage.status, 0, thirdPage.stderr);
  assert.equal(thirdPage.stdout, thirdRepeated.stdout);
  assert.ok(pageCount(firstPage) > 1);
  await rm(firstPath);
  await rm(secondPath);
  await rm(join(fixture.root, "src"), { recursive: true });
  await rm(join(fixture.root, "plugins"), { recursive: true });
  const before = await cacheSnapshot(fixture.cacheDirectory);

  // Act / Assert
  let retainedPredecessors;
  for (const [path, relation] of [
    [firstPath, "predecessor"],
    [secondPath, "predecessor"],
    [thirdPath, "current"],
  ]) {
    const observed = fixture.run(["diagnostics", path]);
    assert.equal(observed.status, 0, observed.stderr);
    assert.doesNotMatch(
      observed.stdout,
      /PRIVATE_SOURCE_MARKER|src\/|positive function|export function|plugins|private-cache/,
    );
    const diagnostics = JSON.parse(observed.stdout);
    assert.equal(diagnostics.currentId, thirdId);
    assert.equal(diagnostics.status, "PENDING");
    assert.equal(diagnostics.settlement, null);
    assert.equal(diagnostics.freshness, "not-checked");
    assert.equal(diagnostics.progress.nextPage, 1);
    const { current, predecessors, requestedRelation, unavailablePredecessor } = diagnostics.lineage;
    assert.equal(requestedRelation, relation);
    assert.equal(unavailablePredecessor, null);
    assert.deepEqual(
      [current, ...predecessors].map((entry) => ({
        requestId: entry.requestId,
        previousRequestId: entry.previousRequestId,
        reason: entry.reason,
        packets: entry.packets,
      })),
      [
        {
          requestId: thirdId,
          previousRequestId: secondId,
          reason: "context-enrichment",
          packets: [
            {
              batchIndex: null,
              pages: pageCount(thirdPage),
              payloadBytes: payloadBytes(thirdPage),
              uniquePages: 1,
              repeatedPages: 1,
            },
          ],
        },
        {
          requestId: secondId,
          previousRequestId: firstId,
          reason: "context-enrichment",
          packets: [
            {
              batchIndex: null,
              pages: pageCount(secondPage),
              payloadBytes: payloadBytes(secondPage),
              uniquePages: 1,
              repeatedPages: 0,
            },
          ],
        },
        {
          requestId: firstId,
          previousRequestId: null,
          reason: "initial",
          packets: [
            {
              batchIndex: null,
              pages: pageCount(firstPage),
              payloadBytes: payloadBytes(firstPage),
              uniquePages: 1,
              repeatedPages: 1,
            },
          ],
        },
      ],
    );
    const [second, first] = predecessors;
    for (const [entry, atDelivery] of [
      [first, firstTiming],
      [second, secondTiming],
    ]) {
      assert.equal(entry.timing.coordinatorMs, atDelivery.coordinatorMs);
      assert.equal(entry.timing.captureMs, atDelivery.captureMs);
      assert.equal(entry.timing.operations, atDelivery.operations);
      assert.ok(entry.timing.wallAgeMs >= atDelivery.wallAgeMs);
      assert.equal(entry.timing.unclassifiedMs, entry.timing.wallAgeMs - entry.timing.coordinatorMs);
    }
    if (retainedPredecessors) {
      assert.deepEqual(predecessors, retainedPredecessors);
    } else {
      retainedPredecessors = predecessors;
    }
  }

  const pending = fixture.run(["diagnostics", thirdPath, "--reporter", "text"]);
  assert.equal(pending.status, 0, pending.stderr);
  assert.match(pending.stdout, /^Positive Validation — PENDING \(publisher:alignment\)$/m);
  assert.match(pending.stdout, /No retained verdict; freshness not checked/);
  assert.match(pending.stdout, new RegExp(`^  Current request: ${thirdId}$`, "m"));
  assert.doesNotMatch(
    pending.stdout,
    /PRIVATE_SOURCE_MARKER|src\/|positive function|export function|plugins|private-cache/,
  );
  assert.deepEqual(await cacheSnapshot(fixture.cacheDirectory), before);
});

test("when diagnostics cannot read a request, private paths and source-bearing errors remain hidden", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t);
  const privatePath = join(fixture.root, "private-customer-source-secret.json");
  await writeFile(privatePath, "PRIVATE_SOURCE_CONTENT not JSON");

  // Act
  const json = fixture.run(["diagnostics", privatePath, "--reporter", "json"]);
  const text = fixture.run(["diagnostics", privatePath, "--reporter", "text"]);

  // Assert
  assert.equal(json.status, 1);
  assert.equal(json.stderr, "");
  assert.deepEqual(JSON.parse(json.stdout), {
    status: "BLOCKED",
    reason: "diagnostics-unavailable",
  });
  assert.equal(text.status, 1);
  assert.equal(text.stderr, "");
  assert.equal(text.stdout, "Diagnostics unavailable — check and verdict unknown\n");
});
