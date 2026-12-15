import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";

import { createRequestIntent } from "#root/omp-plugin/request-intent.js";

const CLI = join(process.cwd(), "bin", "omp-verifier.js");
const POLICY_SOURCE = "export function positive(value) { if (value <= 0) throw new RangeError(); return value; }\n";
const LARGE_HISTORICAL_SOURCE = [
  ...Array.from({ length: 438 }, () => `//${"x".repeat(34)}`),
  `//${"x".repeat(21)}`,
].join("\n");

const PAGED_SOURCE_PATHS = ["src/context-a.js", "src/context-b.js", "src/context-c.js", "src/context-d.js"];

function reviewPageDetails(output) {
  const requestPath = output.match(/^Request path: (.+)$/m)?.[1];
  const requestId = output.match(/^Request ID: (.+)$/m)?.[1];
  const page = output.match(/^Page index: (\d+) of (\d+) \(zero-based\)$/m);
  if (!requestPath || !requestId || !page) return undefined;
  return {
    requestPath,
    requestId,
    index: Number(page[1]),
    count: Number(page[2]),
  };
}

function resumeReview(fixture, requestPath) {
  return fixture.run(["review", requestPath, "--resume", "--reporter", "text"]);
}

function assessmentFor(requestId) {
  return {
    requestId,
    status: "PASS",
    summary: "The positive function rejects non-positive inputs.",
    rationale: "Its value <= 0 guard throws before returning the input.",
    citations: [{ path: "src/policy.js", line: 1, quote: POLICY_SOURCE.trim() }],
  };
}

function evaluateAssessment(fixture, requestPath, assessment, reporter) {
  return fixture.runInput(
    ["evaluate", requestPath, "--assessment", "-", "--reporter", reporter],
    `${JSON.stringify(assessment)}\n`,
  );
}

async function preparationFixture(
  t,
  {
    checkIds = ["publisher:alignment"],
    includeBlockedCheck = false,
    pagedReview = false,
    policySource = POLICY_SOURCE,
    changedPolicySource,
    deletedSource = "export const obsolete = true;\n",
  } = {},
) {
  let pagedSourcePaths = [];
  if (pagedReview) {
    pagedSourcePaths = PAGED_SOURCE_PATHS;
  }

  const sandbox = await mkdtemp(join(tmpdir(), "omp-verifier-preparation-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, "project");
  const packageDirectory = join(root, "plugins", "node_modules");
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: join(sandbox, "agent"),
    OMP_VERIFIER_PACKAGE_DIRECTORY: packageDirectory,
    OMP_VERIFIER_SEMANTIC_CACHE: join(sandbox, "semantic-cache"),
  };
  const provider = join(packageDirectory, "publisher");
  await mkdir(provider, { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "policy.js"), policySource);
  for (const [index, path] of pagedSourcePaths.entries()) {
    await writeFile(join(root, path), `export const context${index} = "baseline";\n`);
  }

  await writeFile(join(root, "src", "obsolete.js"), deletedSource);
  await writeFile(join(provider, "standard.md"), "The changed positive function rejects non-positive inputs.\n");
  const verifications = [];
  for (const id of checkIds) {
    const contract = `./${id.split(":")[1]}.json`;
    await writeFile(
      join(provider, contract),
      JSON.stringify({
        version: 1,
        standardId: id,
        source: "./standard.md",
        gold: "The positive function rejects non-positive inputs.",
        requiredContext: ["changed-code"],
        rubric: [{ id: "validation", question: "Does positive enforce its input invariant?" }],
      }),
    );
    verifications.push({
      id,
      label: "Positive Validation",
      description: "Assesses the supplied validation contract.",
      mode: "agentic",
      contract,
      pathTriggers: ["src/*.js"],
    });
  }
  if (includeBlockedCheck) {
    await writeFile(
      join(provider, "blocked.mjs"),
      `
process.stdout.write(JSON.stringify({
  status: "BLOCKED",
  summary: "A required comparison base is unavailable.",
}));
process.exitCode = 1;
`,
    );
    verifications.push({
      id: "publisher:baseline",
      label: "Baseline",
      description: "Requires an available comparison base.",
      entry: "./blocked.mjs",
      pathTriggers: ["src/*.js"],
    });
  }
  await writeFile(
    join(provider, "package.json"),
    JSON.stringify({
      name: "publisher",
      version: "1.0.0",
      omp: { extensions: ["./index.js"], verifications },
    }),
  );
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Verifier Tests", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "baseline"],
    { cwd: root },
  );
  if (changedPolicySource !== undefined) {
    await writeFile(join(root, "src", "policy.js"), changedPolicySource);
  }
  for (const [index, path] of pagedSourcePaths.entries()) {
    const source = `// ${"review context. ".repeat(900)}\nexport const context${index} = true;\n`;
    await writeFile(join(root, path), source);
  }
  await rm(join(root, "src", "obsolete.js"));
  return {
    root,
    provider,
    run: (args, envOverrides) =>
      spawnSync(process.execPath, [CLI, ...args], {
        cwd: root,
        encoding: "utf8",
        env: { ...env, ...envOverrides },
      }),
    runInput: (args, input) =>
      spawnSync(process.execPath, [CLI, ...args], {
        cwd: root,
        encoding: "utf8",
        input,
        env,
      }),
    runCommand: (command, input) =>
      spawnSync(command, {
        shell: true,
        cwd: root,
        encoding: "utf8",
        input,
        env,
      }),
    pagedSourcePaths,
  };
}

async function githubTipFixture(t, initialPrompt = "Review the published tip.") {
  const { root, provider, run, runInput } = await preparationFixture(t, {
    changedPolicySource: POLICY_SOURCE.replace("value <= 0", "value < 1"),
  });
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=Verifier Tests", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
      { cwd: root, encoding: "utf8" },
    ).trim();
  const base = git("rev-parse", "HEAD");
  git("switch", "--quiet", "--create", "topic");
  git("branch", "-f", "main", base);
  git("commit", "--quiet", "-am", "Change validation");
  git("remote", "add", "origin", "https://github.com/example/project.git");
  await writeFile(
    join(root, ".omp-verifier.json"),
    JSON.stringify({
      requirements: [{ id: "publisher:alignment", path: "src/*.js" }],
    }),
  );
  const head = git("rev-parse", "HEAD");
  const tools = join(root, "tools");
  await mkdir(tools);
  await writeFile(
    join(tools, "gh"),
    `#!/bin/sh
if [ "$*" != "api --hostname github.com $VERIFIER_FIXTURE_PR_PATH" ]; then exit 1; fi
printf '%s\\n' "$VERIFIER_FIXTURE_PR_RESPONSE"
`,
    { mode: 0o700 },
  );
  const sessionId = randomUUID();
  function requestIntent(prompt) {
    return createRequestIntent({ sessionId, prompt });
  }
  const intent = await requestIntent(initialPrompt);
  t.after(() => rm(dirname(intent.path), { recursive: true, force: true }));

  function automatic({
    ref = base,
    targetBranch = "main",
    number = 42,
    observedTarget = targetBranch,
    bindTarget = true,
    finalReview = false,
    generation,
    fresh = false,
    request = intent.handle,
    reporter = "json",
    paths = [],
  } = {}) {
    const url = `https://github.com/example/project/pull/${number}`;
    const args = ["automatic", "--base", ref, "--request", request, "--github-pr", url, "--reporter", reporter];
    if (bindTarget) args.push("--target-branch", targetBranch);
    if (finalReview) args.push("--final-review");
    if (fresh) args.push("--fresh");
    args.push(...paths);
    return run(args, {
      PATH: [tools, process.env.PATH].join(delimiter),
      OMP_VERIFIER_GENERATION: generation && JSON.stringify(generation),
      VERIFIER_FIXTURE_PR_PATH: `repos/example/project/pulls/${number}`,
      VERIFIER_FIXTURE_PR_RESPONSE: JSON.stringify({
        number,
        html_url: url,
        state: "open",
        base: { ref: observedTarget, sha: base, repo: { full_name: "example/project" } },
        head: { sha: head, repo: { full_name: "example/project" } },
      }),
    });
  }

  return { automatic, git, provider, requestIntent, run, runInput };
}

function preparedTip(result) {
  assert.equal(result.status, 0, result.stderr);
  const [check] = JSON.parse(result.stdout);
  assert.equal(check.status, "PENDING", check.evidence);
  return check.reviewRequest;
}

test("when a ref and SHA identify the same confirmed GitHub tip, preserves the current request", async (t) => {
  // Arrange
  const { automatic, git, run } = await githubTipFixture(t);
  const first = preparedTip(automatic({ ref: "main" }));

  // Act
  const repeated = preparedTip(automatic());
  git("branch", "-f", "main", "HEAD");
  const resumed = run(["review", first.path]);

  // Assert
  assert.equal(repeated.requestId, first.requestId);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout)[0].reviewRequest.requestId, first.requestId);
});

test("transcript paths do not displace a pending review of the same confirmed tip", async (t) => {
  const { automatic, run } = await githubTipFixture(t);
  const first = preparedTip(automatic());

  const repeated = preparedTip(automatic({ paths: ["src/policy.js", "uncommitted.js"] }));
  const diagnostics = run(["diagnostics", first.path]);

  assert.equal(repeated.requestId, first.requestId);
  assert.equal(diagnostics.status, 0, diagnostics.stderr);
  assert.equal(JSON.parse(diagnostics.stdout).currentId, first.requestId);
});

test("when a confirmed GitHub tip is explicitly reassessed, only a new accepted verdict replaces the retained failure", async (t) => {
  // Arrange: accept a failure under the original interpretation of the handoff.
  const fixture = await githubTipFixture(t, "Review whether the guard accepts all positive numbers.");
  const initial = preparedTip(fixture.automatic());
  const initialPage = resumeReview(fixture, initial.path);
  assert.equal(initialPage.status, 0, initialPage.stderr);
  assert.equal(reviewPageDetails(initialPage.stdout).requestId, initial.requestId);

  const citation = { path: "src/policy.js", line: 1, quote: POLICY_SOURCE.trim().replace("value <= 0", "value < 1") };
  const failure = evaluateAssessment(
    fixture,
    initial.path,
    {
      requestId: initial.requestId,
      status: "FAIL",
      summary: "The guard rejects positive fractions.",
      rationale: "Values between zero and one are positive but the changed guard rejects them.",
      citations: [citation],
      findings: [{ path: citation.path, line: citation.line, summary: "Accept positive fractions." }],
    },
    "json",
  );
  assert.equal(failure.status, 1, failure.stderr);
  const [acceptedFailure] = JSON.parse(failure.stdout);
  assert.equal(acceptedFailure.status, "FAIL", acceptedFailure.evidence);
  assert.equal(acceptedFailure.evaluation.requestId, initial.requestId);

  // An unchanged normal run returns the accepted verdict and identifies it as retained.
  const repeated = fixture.automatic();
  assert.equal(repeated.status, 1, repeated.stderr);
  const [retained] = JSON.parse(repeated.stdout);
  assert.equal(retained.status, "FAIL");
  assert.equal(retained.evaluation.requestId, initial.requestId);
  assert.equal(retained.evaluation.reused, true);
  const retainedText = fixture.automatic({ reporter: "text" });
  assert.equal(retainedText.status, 1, retainedText.stderr);
  assert.match(retainedText.stdout, /^.*retained assessment.*$/im);

  // Explicitly prepare a new assessment for the corrected handoff, without changing the tip.
  const correctedIntent = await fixture.requestIntent(
    "Correction: inputs are integers. Review whether the guard rejects non-positive integers.",
  );
  const corrected = preparedTip(fixture.automatic({ request: correctedIntent.handle, fresh: true }));
  assert.notEqual(corrected.requestId, initial.requestId);
  assert.deepEqual(corrected.scope.automatic.tipReviewTarget, initial.scope.automatic.tipReviewTarget);
  assert.deepEqual(corrected.scope.automatic.tipReviewTarget, {
    url: "https://github.com/example/project/pull/42",
    targetBranch: "main",
    baseCommit: fixture.git("rev-parse", "main"),
    headCommit: fixture.git("rev-parse", "HEAD"),
  });
  assert.equal(corrected.scope.automatic.delivery.reviewScope, "commit");
  assert.equal(preparedTip(fixture.automatic({ request: correctedIntent.handle })).requestId, corrected.requestId);

  const historicalReview = fixture.run(["review", initial.path]);
  assert.equal(historicalReview.status, 0, historicalReview.stderr);
  const [history] = JSON.parse(historicalReview.stdout);
  assert.equal(history.status, "SUPERSEDED");
  assert.deepEqual(history.historicalResult, acceptedFailure);
  assert.equal(history.evaluation.supersededBy, corrected.requestId);

  const correctedPage = resumeReview(fixture, corrected.path);
  assert.equal(correctedPage.status, 0, correctedPage.stderr);
  assert.equal(reviewPageDetails(correctedPage.stdout).requestId, corrected.requestId);
  const evaluation = evaluateAssessment(
    fixture,
    corrected.path,
    {
      requestId: corrected.requestId,
      status: "PASS",
      summary: "The guard rejects non-positive integers.",
      rationale: "For integer values, value < 1 rejects exactly zero and negative inputs.",
      citations: [citation],
    },
    "json",
  );
  assert.equal(evaluation.status, 0, evaluation.stderr);
  const [acceptedPass] = JSON.parse(evaluation.stdout);
  assert.equal(acceptedPass.status, "PASS", acceptedPass.evidence);
  assert.equal(acceptedPass.evaluation.requestId, corrected.requestId);
  assert.deepEqual(acceptedPass.scope, acceptedFailure.scope);
  assert.equal(acceptedPass.scope.mode, "changed-lines");
  assert.equal(acceptedPass.scope.reviewScope, "commit");
  assert.equal(acceptedPass.scope.baseCommit, fixture.git("rev-parse", "main"));
  assert.equal(acceptedPass.scope.headCommit, fixture.git("rev-parse", "HEAD"));

  const current = fixture.automatic({ request: correctedIntent.handle });
  assert.equal(current.status, 0, current.stderr);
  const [currentResult] = JSON.parse(current.stdout);
  assert.equal(currentResult.status, "PASS");
  assert.equal(currentResult.evaluation.requestId, corrected.requestId);
  assert.equal(currentResult.evaluation.reused, true);

  const retainedHistory = fixture.run(["review", initial.path]);
  assert.equal(retainedHistory.status, 0, retainedHistory.stderr);
  assert.deepEqual(JSON.parse(retainedHistory.stdout)[0], history);
});

for (const [description, change, reason, initialOptions] of [
  ["target branch", { targetBranch: "release" }, "tip-target-branch-changed"],
  ["pull request", { number: 43 }, "tip-pull-request-changed"],
  ["confirmation is removed", { bindTarget: false }, "tip-target-confirmation-removed"],
  ["confirmation is added", { bindTarget: true }, "tip-target-confirmation-added", { bindTarget: false }],
  ["review scope", { finalReview: true }, "fresh-preparation"],
]) {
  test(`when GitHub tip identity differs (${description}), explains renewal without reusing the earlier request`, async (t) => {
    // Arrange
    const { automatic, run } = await githubTipFixture(t);
    const first = preparedTip(automatic(initialOptions));

    // Act
    const different = preparedTip(automatic(change));
    const diagnostics = JSON.parse(run(["diagnostics", first.path]).stdout);
    const [old] = JSON.parse(run(["review", first.path]).stdout);

    // Assert
    assert.notEqual(different.requestId, first.requestId);
    assert.equal(diagnostics.currentId, null);
    assert.equal(diagnostics.status, "UNKNOWN");
    assert.equal(diagnostics.settlement, null);
    const replacement = JSON.parse(run(["diagnostics", different.path]).stdout);
    assert.deepEqual(replacement.renewal, { reason, previousRequestId: first.requestId });
    assert.equal(old.status, "SUPERSEDED");
    assert.equal(old.reviewRequest, undefined);
  });
}

test("final diagnostics follow a pinned renewal but not a separate preparation at identical revisions", async (t) => {
  const { automatic, run } = await githubTipFixture(t);
  const first = preparedTip(automatic({ finalReview: true }));
  const renewed = preparedTip(run(["review", first.path, "--max-context-paths", "31"]));
  const matched = JSON.parse(run(["diagnostics", first.path]).stdout);
  assert.equal(matched.currentId, renewed.requestId);
  assert.equal(matched.status, "PENDING");

  const separate = preparedTip(run(["automatic", "--base", "main", "--final-review"]));
  assert.notEqual(separate.requestId, renewed.requestId);
  const unmatched = JSON.parse(run(["diagnostics", first.path]).stdout);
  assert.equal(unmatched.status, "UNKNOWN");
  assert.equal(unmatched.currentId, null);
  assert.equal(unmatched.settlement, null);
});

test("when provider guidance changes, a GitHub tip needs a fresh request even on unchanged revisions", async (t) => {
  // Arrange
  const { automatic, provider } = await githubTipFixture(t);
  const first = preparedTip(automatic());
  const newGuidance = "Explain why the value guard runs before the return.\n";
  await writeFile(join(provider, "standard.md"), newGuidance);

  // Act
  const repeated = preparedTip(automatic({ ref: "main" }));

  // Assert
  assert.notEqual(repeated.requestId, first.requestId);
  assert.equal(repeated.standard.sourceDetails.text, newGuidance);
});

test("when the verifier generation changes, a GitHub tip needs a fresh request", async (t) => {
  // Arrange
  const { automatic } = await githubTipFixture(t);
  const generation = { id: randomUUID(), digest: "a".repeat(64), packages: [] };
  const first = preparedTip(automatic({ generation }));

  // Act
  const repeated = preparedTip(
    automatic({
      ref: "main",
      generation: { ...generation, id: randomUUID(), digest: "b".repeat(64) },
    }),
  );

  // Assert
  assert.notEqual(repeated.requestId, first.requestId);
});

test("when the checkout head moves, an existing GitHub tip request cannot resume it", async (t) => {
  // Arrange
  const { automatic, git, run } = await githubTipFixture(t);
  const first = preparedTip(automatic());
  git("commit", "--quiet", "--allow-empty", "-m", "Advance topic");

  // Act
  const resumed = run(["review", first.path]);

  // Assert
  assert.equal(resumed.status, 0, resumed.stderr);
  const [old] = JSON.parse(resumed.stdout);
  assert.equal(old.status, "SUPERSEDED");
  assert.equal(old.reviewRequest, undefined);
});

test("when the intended target is unconfirmed, blocks the automatic tip without consuming the pending request", async (t) => {
  // Arrange
  const { automatic } = await githubTipFixture(t);
  const first = preparedTip(automatic());

  // Act
  const mismatched = automatic({ observedTarget: "release" });
  const repeated = preparedTip(automatic({ ref: "main" }));

  // Assert
  assert.equal(mismatched.status, 1);
  const [block] = JSON.parse(mismatched.stdout);
  assert.equal(block.id, "verifier:pr-eligibility");
  assert.equal(block.status, "BLOCKED");
  assert.equal(repeated.requestId, first.requestId);
});

test("when automatic receives a larger source cap, it recovers a full authenticated historical deletion", async (t) => {
  // Arrange
  const changedPolicySource = POLICY_SOURCE.replace("value <= 0", "value < 1");
  const fixture = await preparationFixture(t, {
    changedPolicySource,
    deletedSource: LARGE_HISTORICAL_SOURCE,
  });

  // Act
  const prepared = fixture.run(["automatic", "src/policy.js", "src/obsolete.js", "--max-source-bytes", "32768"]);
  const result = JSON.parse(prepared.stdout)[0];
  const firstPage = fixture.run(["review", result.reviewRequest.path, "--reporter", "text"]);
  const review = reviewPageDetails(firstPage.stdout);
  const pageReads = [firstPage];
  for (let pageIndex = 1; pageIndex < review.count; pageIndex += 1) {
    pageReads.push(
      fixture.run(["review", result.reviewRequest.path, "--reporter", "text", "--page", String(pageIndex)]),
    );
  }
  const deletedLine = LARGE_HISTORICAL_SOURCE.split("\n")[438];
  const assessment = {
    requestId: result.reviewRequest.requestId,
    status: "PASS",
    summary: "The changed positive function rejects values below one.",
    rationale: "Its value < 1 guard throws before returning the input.",
    citations: [
      {
        path: "src/policy.js",
        line: 1,
        quote: changedPolicySource.trim(),
      },
      {
        path: "src/obsolete.js",
        line: 439,
        quote: deletedLine,
      },
    ],
  };
  const evaluation = fixture.runInput(
    ["evaluate", result.reviewRequest.path, "--assessment", "-"],
    `${JSON.stringify(assessment)}\n`,
  );
  const completed = JSON.parse(evaluation.stdout)[0];

  // Assert
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(Buffer.byteLength(LARGE_HISTORICAL_SOURCE), 16229);
  assert.equal(LARGE_HISTORICAL_SOURCE.split("\n").length, 439);
  assert.ok(
    pageReads.every((page) => page.status === 0),
    pageReads.map((page) => page.stderr).join("\n"),
  );
  assert.equal(result.status, "PENDING");
  assert.deepEqual(result.reviewRequest.scope.changedPaths, ["src/obsolete.js", "src/policy.js"]);
  assert.equal(result.reviewRequest.scope.maxSourceBytes, 32768);
  assert.equal(result.reviewRequest.context.evidenceBudget.maxSourceBytes, 32768);
  const changedPolicy = result.reviewRequest.context.changedCode.find((record) => record.path === "src/policy.js");
  const deletion = result.reviewRequest.context.changedCode.find((record) => record.path === "src/obsolete.js");
  assert.equal(changedPolicy.content, changedPolicySource);
  assert.equal(deletion.state, "deleted");
  assert.equal(deletion.content, LARGE_HISTORICAL_SOURCE);
  assert.equal(evaluation.status, 0, evaluation.stderr);
  assert.equal(completed.status, "PASS");
  assert.match(completed.evidence, /src\/obsolete\.js:439 \(deleted\)/);
});

test("when manual verify receives a larger source cap, changed historical deletions remain in its review scope", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t, {
    changedPolicySource: POLICY_SOURCE.replace("value <= 0", "value < 1"),
    deletedSource: LARGE_HISTORICAL_SOURCE,
  });

  // Act
  const prepared = fixture.run(["verify", "publisher:alignment", "--tier", "quality", "--max-source-bytes", "32768"]);
  const result = JSON.parse(prepared.stdout)[0];

  // Assert
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(result.status, "PENDING");
  assert.equal(result.reviewRequest.scope.maxSourceBytes, 32768);
  assert.deepEqual(result.reviewRequest.scope.changedPaths, ["src/obsolete.js", "src/policy.js"]);
  assert.equal(
    result.reviewRequest.context.changedCode.find((record) => record.path === "src/obsolete.js").content,
    LARGE_HISTORICAL_SOURCE,
  );
});

test("when worktree automatic receives a larger source cap, it recovers deleted source from the current worktree", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t, {
    changedPolicySource: POLICY_SOURCE.replace("value <= 0", "value < 1"),
    deletedSource: LARGE_HISTORICAL_SOURCE,
  });

  // Act
  const prepared = fixture.run(["automatic", "--worktree", "--max-source-bytes", "32768"]);
  const result = JSON.parse(prepared.stdout)[0];

  // Assert
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.equal(result.status, "PENDING");
  assert.equal(result.reviewRequest.scope.maxSourceBytes, 32768);
  assert.deepEqual(result.reviewRequest.scope.changedPaths, ["src/obsolete.js", "src/policy.js"]);
  assert.equal(
    result.reviewRequest.context.changedCode.find((record) => record.path === "src/obsolete.js").content,
    LARGE_HISTORICAL_SOURCE,
  );
});

test("when a default automatic capture follows an explicit override, bounded chunks replace the one-off whole-source cap", async (t) => {
  // Arrange
  const changedPolicySource = POLICY_SOURCE.replace("value <= 0", "value < 1");
  const fixture = await preparationFixture(t, {
    changedPolicySource,
    deletedSource: LARGE_HISTORICAL_SOURCE,
  });
  const admitted = fixture.run(["automatic", "src/policy.js", "src/obsolete.js", "--max-source-bytes", "32768"]);
  const admittedResult = JSON.parse(admitted.stdout)[0];

  // Act
  const defaultCapture = fixture.run(["automatic", "src/policy.js", "src/obsolete.js"]);
  const defaultResult = JSON.parse(defaultCapture.stdout)[0];
  const deletedChunks = defaultResult.reviewRequest.context.changedCode.filter(
    (record) => record.path === "src/obsolete.js",
  );
  const assessment = {
    requestId: defaultResult.reviewRequest.requestId,
    status: "PASS",
    summary: "The changed positive function rejects values below one.",
    rationale: "Its value < 1 guard throws before returning the input.",
    citations: [
      {
        path: "src/policy.js",
        line: 1,
        quote: changedPolicySource.trim(),
      },
    ],
  };
  const evaluation = fixture.runInput(
    ["evaluate", defaultResult.reviewRequest.path, "--assessment", "-"],
    `${JSON.stringify(assessment)}\n`,
  );
  const completed = JSON.parse(evaluation.stdout)[0];

  // Assert
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.equal(admittedResult.status, "PENDING");
  assert.equal(admittedResult.reviewRequest.scope.maxSourceBytes, 32768);
  assert.equal(defaultCapture.status, 0, defaultCapture.stderr);
  assert.equal(defaultResult.status, "PENDING");
  assert.equal(defaultResult.reviewRequest.scope.maxSourceBytes, 16000);
  assert.ok(deletedChunks.every((record) => record.state === "deleted" && Buffer.byteLength(record.content) <= 16000));
  assert.equal(deletedChunks.map((record) => record.content).join("\n"), LARGE_HISTORICAL_SOURCE);
  assert.deepEqual(defaultResult.reviewRequest.context.missingChangedPaths, []);
  assert.deepEqual(defaultResult.reviewRequest.missingContext, []);
  assert.equal(defaultResult.reviewRequest.scope.sourceRecovery.chunkBytes, 16000);
  assert.equal(evaluation.status, 0, evaluation.stderr);
  assert.equal(completed.status, "PASS");
});

test("when checks, review or evaluate receives a source cap, CLI rejects the unsupported command before dispatch", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t);
  const unsupportedCommands = [
    ["checks"],
    ["review", "unavailable.json"],
    ["evaluate", "unavailable.json", "--assessment", "{}"],
  ];

  // Act
  const results = unsupportedCommands.map((args) => fixture.run([...args, "--max-source-bytes", "32768"]));

  // Assert
  for (const result of results) {
    assert.equal(result.status, 2, result.stderr);
  }
});

test("when automatic receives a malformed or out-of-range source cap, CLI rejects it before preparation", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t);
  const invalidCaps = ["15999", "32768.5"];

  // Act
  const results = invalidCaps.map((value) => fixture.run(["automatic", "src/policy.js", "--max-source-bytes", value]));

  // Assert
  for (const result of results) {
    assert.equal(result.status, 2, result.stderr);
  }
});

test("when preparation returns one pending review, its first text response exposes current code and authenticated deletions", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t);

  // Act
  const prepared = fixture.run([
    "automatic",
    "src/policy.js",
    "src/obsolete.js",
    "--reporter",
    "text",
    "--failures-only",
  ]);

  // Assert
  assert.equal(prepared.status, 0);
  const fragment = prepared.stdout.split("JSON fragment:\n")[1].split("\nNext page index:")[0].replaceAll("\\\n", "");
  const result = JSON.parse(fragment)[0];
  assert.equal(result.status, "PENDING");
  assert.deepEqual(result.reviewRequest.scope.changedPaths, ["src/obsolete.js", "src/policy.js"]);
  assert.deepEqual(result.reviewRequest.context.changedCode.find((record) => record.path === "src/policy.js").content, {
    1: POLICY_SOURCE.trim(),
    2: "",
  });
  assert.equal(
    result.reviewRequest.context.changedCode.find((record) => record.path === "src/obsolete.js").state,
    "deleted",
  );
});

test("when preparation returns multiple pending reviews, each handle remains separately inspectable without concatenated pages", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t, {
    checkIds: ["publisher:first", "publisher:second"],
    pagedReview: true,
  });

  // Act
  const prepared = fixture.run([
    "automatic",
    "src/policy.js",
    "src/obsolete.js",
    ...fixture.pagedSourcePaths,
    "--reporter",
    "text",
    "--failures-only",
  ]);

  // Assert
  assert.equal(prepared.status, 0);
  assert.deepEqual(prepared.stdout.match(/^PENDING publisher:[a-z]+$/gm), [
    "PENDING publisher:first",
    "PENDING publisher:second",
  ]);
  assert.doesNotMatch(prepared.stdout, /^Page index:/m);
  const paths = [...prepared.stdout.matchAll(/^ {2}Review request: (.+)$/gm)].map((match) => match[1]);
  assert.equal(paths.length, 2);
  const inspected = paths.map((path) => fixture.run(["review", path]));
  const results = inspected.map((result) => {
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout)[0];
  });
  assert.deepEqual(
    results.map((result) => result.id),
    ["publisher:first", "publisher:second"],
  );

  for (const result of results) {
    const { path, requestId } = result.reviewRequest;
    const resumed = resumeReview(fixture, path);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(resumed.stdout.match(/^Page index:/gm)?.length, 1);
    const page = reviewPageDetails(resumed.stdout);
    assert.equal(page.requestId, requestId);
    assert.equal(page.index, 0);
    assert.ok(page.count > 1);
  }
});

test("when a final review page supplies evaluation, acceptance and exact retry both complete silently", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t);
  const prepared = fixture.run([
    "automatic",
    "src/policy.js",
    "src/obsolete.js",
    "--reporter",
    "text",
    "--failures-only",
  ]);
  const fragment = prepared.stdout.split("JSON fragment:\n")[1].split("\nNext page index:")[0].replaceAll("\\\n", "");
  const result = JSON.parse(fragment)[0];
  const nextCommand = prepared.stdout.match(/^Next command: (.+)$/m)[1];
  const assessment = `${JSON.stringify({
    requestId: result.reviewRequest.requestId,
    status: "PASS",
    summary: "The positive function rejects non-positive inputs.",
    rationale: "Its explicit value <= 0 guard throws before returning the input.",
    citations: [
      {
        path: "src/policy.js",
        line: 1,
        quote: POLICY_SOURCE.trim(),
      },
    ],
  })}\n`;

  // Act
  const evaluated = fixture.runCommand(nextCommand, assessment);
  const replay = fixture.runCommand(nextCommand, assessment);

  // Assert
  assert.equal(evaluated.status, 0, evaluated.stderr);
  assert.equal(evaluated.stdout, "");
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(replay.stdout, "");
});

test("when an independent assessment is blocked, the evaluation returns a deliverable note linked to the recorded evidence", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t);
  const prepared = fixture.run(["automatic", "src/policy.js", "--reporter", "text"]);
  const request = reviewPageDetails(prepared.stdout);
  const command = prepared.stdout.match(/^Next command: (.+)$/m)[1];
  const assessment = {
    requestId: request.requestId,
    status: "BLOCKED",
    summary: "The deployment configuration is unavailable.",
    rationale: "The captured policy alone cannot establish the deployed input.",
    citations: [{ path: "src/policy.js", line: 1, quote: POLICY_SOURCE.trim() }],
    nextCheck: "Supply the deployment configuration.",
  };

  // Act
  const evaluated = fixture.runCommand(command, JSON.stringify(assessment));
  const note = evaluated.stderr.split("Single-check blocker note:\n")[1];

  // Assert
  assert.equal(evaluated.status, 1, evaluated.stderr);
  assert.match(note, /Independent verification · BLOCKED/);
  const id = note.match(/ ([a-f0-9]{64}) --reporter text\n$/)[1];
  const report = JSON.parse(fixture.run(["report", "show", id]).stdout);
  assert.equal(`${report.note}\n`, note);
  const [{ result }] = report.groups[0].checks;
  assert.equal(result.id, "publisher:alignment");
  assert.equal(result.status, assessment.status);
  assert.equal(result.evaluation.requestId, request.requestId);
  assert.equal(result.summary, assessment.summary);
  assert.equal(result.nextCheck, assessment.nextCheck);
  assert.match(result.evidence, /captured policy alone cannot establish the deployed input/);
});

test("when pending review and final blocked checks are mixed, failure-only retains both and final BLOCKED wins", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t, {
    includeBlockedCheck: true,
  });

  // Act
  const result = fixture.run([
    "automatic",
    "src/policy.js",
    "src/obsolete.js",
    "--reporter",
    "text",
    "--failures-only",
  ]);

  // Assert
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^PENDING publisher:alignment$/m);
  assert.match(result.stdout, /^BLOCKED publisher:baseline$/m);
});

test("when an invalid retained range is replaced, recovery preserves earlier evidence and complete scope", async (t) => {
  // Arrange
  const source = [
    POLICY_SOURCE.trimEnd(),
    "export const validationRules = [",
    ...Array.from(
      { length: 250 },
      (_, index) => `  { id: "rule-${index}", minimum: 0, maximum: 10, domain: "threshold-validation" },`,
    ),
    "];",
    "",
  ].join("\n");
  const firstSelector = "src/policy.js#L1-L120";
  const invalidSelector = "src/policy.js#L121-L300";
  const correctedSelector = `src/policy.js#L121-L${source.split("\n").length}`;
  const standardPath = "plugins/node_modules/publisher/standard.md";
  const fixture = await preparationFixture(t, { policySource: source });
  const prepared = JSON.parse(fixture.run(["automatic", "src/policy.js", "src/obsolete.js"]).stdout)[0];
  const partial = JSON.parse(
    fixture.run(["review", prepared.reviewRequest.path, "--context", firstSelector, "--context", standardPath]).stdout,
  )[0];
  const invalid = JSON.parse(
    fixture.run(["review", partial.reviewRequest.path, "--context", invalidSelector]).stdout,
  )[0];

  // Act
  const correction = fixture.run([
    "review",
    invalid.reviewRequest.path,
    "--remove-context",
    invalidSelector,
    "--context",
    correctedSelector,
  ]);
  const recovered = JSON.parse(correction.stdout)[0];
  const evaluation = evaluateAssessment(
    fixture,
    recovered.reviewRequest.path,
    assessmentFor(recovered.reviewRequest.requestId),
    "json",
  );
  const completed = JSON.parse(evaluation.stdout)[0];

  // Assert
  assert.ok(invalid.reviewRequest.context.missingChangedPaths.includes("src/policy.js"));
  assert.equal(correction.status, 0, correction.stderr);
  assert.notEqual(recovered.reviewRequest.requestId, invalid.reviewRequest.requestId);
  assert.deepEqual(recovered.reviewRequest.scope.changedPaths, ["src/obsolete.js", "src/policy.js"]);
  assert.deepEqual(recovered.reviewRequest.scope.contextPaths, [firstSelector, standardPath, correctedSelector]);
  assert.deepEqual(recovered.reviewRequest.context.missingChangedPaths, []);
  const coverage = recovered.reviewRequest.context.changedCodeCoverage.find(
    (record) => record.path === "src/policy.js",
  );
  assert.equal(coverage.complete, true);
  const deletion = recovered.reviewRequest.context.changedCode.find((record) => record.path === "src/obsolete.js");
  assert.equal(deletion.state, "deleted");
  assert.equal(deletion.content[1], "export const obsolete = true;");
  assert.equal(evaluation.status, 0, evaluation.stderr);
  assert.equal(completed.status, "PASS");
});

test("when removal names an unretained selector, the current request remains assessable", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t);
  const prepared = JSON.parse(fixture.run(["automatic", "src/policy.js"]).stdout)[0];
  const request = prepared.reviewRequest;

  // Act
  const rejected = fixture.run(["review", request.path, "--remove-context", "src/policy.js#L99-L100"]);
  const completed = evaluateAssessment(fixture, request.path, assessmentFor(request.requestId), "json");

  // Assert
  assert.equal(rejected.status, 1, rejected.stderr);
  const failure = JSON.parse(rejected.stdout)[0];
  assert.equal(failure.status, "BLOCKED");
  assert.ok(failure.evidence.includes("src/policy.js#L99-L100"));
  assert.equal(completed.status, 0, completed.stderr);
  assert.equal(JSON.parse(completed.stdout)[0].status, "PASS");
});

test("when a text review skips pages, evaluation remains pending until every missing page is delivered", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t, {
    pagedReview: true,
  });
  const sourcePaths = ["src/policy.js", "src/obsolete.js", ...fixture.pagedSourcePaths];
  const prepared = fixture.run(["automatic", ...sourcePaths, "--reporter", "text", "--failures-only"]);
  const firstPage = reviewPageDetails(prepared.stdout);
  const finalPage = fixture.run([
    "review",
    firstPage.requestPath,
    "--reporter",
    "text",
    "--page",
    String(firstPage.count - 1),
  ]);
  const skippedPages = Array.from({ length: firstPage.count - 2 }, (_, index) => index + 1);
  const assessment = assessmentFor(firstPage.requestId);

  // Act
  const jsonAttempt = evaluateAssessment(fixture, firstPage.requestPath, assessment, "json");
  const pending = JSON.parse(jsonAttempt.stdout)[0];
  const textAttempt = evaluateAssessment(fixture, firstPage.requestPath, assessment, "text");
  const recoveredPage = reviewPageDetails(textAttempt.stdout);
  for (const pageIndex of skippedPages.slice(1)) {
    fixture.run(["review", firstPage.requestPath, "--reporter", "text", "--page", String(pageIndex)]);
  }
  const completed = evaluateAssessment(fixture, firstPage.requestPath, assessment, "text");
  const replay = evaluateAssessment(fixture, firstPage.requestPath, assessment, "text");

  // Assert
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.ok(firstPage.count >= 3);
  assert.equal(finalPage.status, 0, finalPage.stderr);
  assert.equal(jsonAttempt.status, 0, jsonAttempt.stderr);
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.reviewRequest.requestId, firstPage.requestId);
  assert.deepEqual(pending.reviewProgress.missingPages, skippedPages);
  assert.equal(textAttempt.status, 0, textAttempt.stderr);
  assert.equal(recoveredPage.requestId, firstPage.requestId);
  assert.equal(recoveredPage.index, skippedPages[0]);
  assert.equal(completed.status, 0, completed.stderr);
  assert.match(completed.stdout, /^PASS publisher:alignment$/m);
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(replay.stdout, completed.stdout);
});

test("when some pages were skipped, resume delivers each unread page before returning the assessment command", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t, {
    pagedReview: true,
  });
  const prepared = fixture.run([
    "automatic",
    "src/policy.js",
    "src/obsolete.js",
    ...fixture.pagedSourcePaths,
    "--reporter",
    "text",
    "--failures-only",
  ]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const firstPage = reviewPageDetails(prepared.stdout);
  assert.equal(firstPage.index, 0);
  assert.ok(firstPage.count >= 3);

  const { requestPath, requestId, count } = firstPage;
  const lastIndex = count - 1;
  const lastPage = fixture.run(["review", requestPath, "--reporter", "text", "--page", String(lastIndex)]);
  assert.equal(lastPage.status, 0, lastPage.stderr);
  assert.equal(reviewPageDetails(lastPage.stdout).index, lastIndex);

  // Act / Assert
  for (let expectedIndex = 1; expectedIndex < lastIndex; expectedIndex += 1) {
    const resumed = resumeReview(fixture, requestPath);
    assert.equal(resumed.status, 0, resumed.stderr);
    assert.equal(resumed.stdout.match(/^Page index:/gm)?.length, 1);
    const page = reviewPageDetails(resumed.stdout);
    assert.equal(page.requestId, requestId);
    assert.equal(page.index, expectedIndex);
  }

  const ready = resumeReview(fixture, requestPath);
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(ready.stdout.match(/^Page index:/gm)?.length, 1);
  assert.equal(reviewPageDetails(ready.stdout).index, lastIndex);

  const nextCommand = ready.stdout.match(/^Next command: (.+)$/m)?.[1];
  assert.match(nextCommand, /\bevaluate\b/);
  const assessment = assessmentFor(requestId);
  const completed = fixture.runCommand(nextCommand, `${JSON.stringify(assessment)}\n`);
  assert.equal(completed.status, 0, completed.stderr);
  const replay = evaluateAssessment(fixture, requestPath, assessment, "json");
  assert.equal(replay.status, 0, replay.stderr);
  assert.equal(JSON.parse(replay.stdout)[0].status, "PASS");
});

test("when context renewal replaces a fully delivered review, the new request cannot reuse old page receipts", async (t) => {
  // Arrange
  const fixture = await preparationFixture(t, {
    pagedReview: true,
  });
  const sourcePaths = ["src/policy.js", "src/obsolete.js", ...fixture.pagedSourcePaths];
  const prepared = fixture.run(["automatic", ...sourcePaths, "--reporter", "text", "--failures-only"]);
  const original = reviewPageDetails(prepared.stdout);
  for (let index = 1; index < original.count; index += 1) {
    fixture.run(["review", original.requestPath, "--reporter", "text", "--page", String(index)]);
  }

  // Act
  const contextRenewal = fixture.run([
    "review",
    original.requestPath,
    "--context",
    "plugins/node_modules/publisher/standard.md",
    "--reporter",
    "text",
  ]);
  const renewed = reviewPageDetails(contextRenewal.stdout);
  const staleResume = resumeReview(fixture, original.requestPath);
  const resumedReplacement = reviewPageDetails(staleResume.stdout);
  const lateRead = fixture.run([
    "review",
    original.requestPath,
    "--reporter",
    "text",
    "--page",
    String(original.count - 1),
  ]);
  const replacementPage = reviewPageDetails(lateRead.stdout);
  const assessment = evaluateAssessment(fixture, renewed.requestPath, assessmentFor(renewed.requestId), "json");
  const pending = JSON.parse(assessment.stdout)[0];
  const currentResume = resumeReview(fixture, renewed.requestPath);
  const resumedCurrent = reviewPageDetails(currentResume.stdout);

  // Assert
  assert.equal(contextRenewal.status, 0, contextRenewal.stderr);
  assert.notEqual(renewed.requestId, original.requestId);
  assert.equal(renewed.index, 0);
  assert.equal(staleResume.status, 0, staleResume.stderr);
  assert.equal(resumedReplacement.requestPath, renewed.requestPath);
  assert.equal(resumedReplacement.requestId, renewed.requestId);
  assert.equal(resumedReplacement.index, 0);
  assert.equal(lateRead.status, 0, lateRead.stderr);
  assert.equal(replacementPage.requestId, renewed.requestId);
  assert.equal(replacementPage.index, 0);
  assert.equal(assessment.status, 0, assessment.stderr);
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.reviewRequest.requestId, renewed.requestId);
  assert.deepEqual(
    pending.reviewProgress.missingPages,
    Array.from({ length: renewed.count - 1 }, (_, index) => index + 1),
  );
  assert.equal(currentResume.status, 0, currentResume.stderr);
  assert.equal(resumedCurrent.requestId, renewed.requestId);
  assert.equal(resumedCurrent.index, 1);
});
