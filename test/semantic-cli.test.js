import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { createRequestIntent, openRequestWaiverAuthority } from "#root/omp-plugin/request-intent.js";

const cliPath = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));
const policySource = "export function positive(value) { if (value <= 0) throw new RangeError(); return value; }\n";

async function createSemanticCliProject(t, { source, cost, executableChecks = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-semantic-cli-"));
  t.after(() =>
    rm(root, {
      recursive: true,
      force: true,
    }),
  );
  const provider = join(root, "plugins", "node_modules", "publisher");
  const cacheDirectory = join(root, "private-cache");
  await mkdir(provider, {
    recursive: true,
  });
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "policy.js"), source ?? policySource);
  await writeFile(join(root, "src", "first.js"), "export const first = true;\n");
  await writeFile(join(root, "src", "second.js"), "export const second = true;\n");
  await writeFile(join(provider, "standard.md"), "The positive function rejects non-positive inputs.\n");
  const contract = {
    version: 1,
    standardId: "publisher:alignment",
    source: "./standard.md",
    gold: "The positive function rejects non-positive inputs.",
    requiredContext: ["changed-code"],
    rubric: [
      {
        id: "validation",
        question: "Does positive enforce its input invariant?",
      },
    ],
  };
  await writeFile(join(provider, "alignment.json"), JSON.stringify(contract));
  const manifest = {
    name: "publisher",
    version: "1.0.0",
    omp: {
      extensions: ["./index.js"],
      verifications: [
        {
          id: "publisher:alignment",
          label: "Positive Validation",
          description: "Assesses the validation invariant.",
          mode: "agentic",
          cost,
          contract: "./alignment.json",
          pathTriggers: ["src/*.js"],
        },
        ...executableChecks.map(({ name, cost, timeoutMs }) => ({
          id: `publisher:${name}`,
          label: name,
          description: "Checks the selected paths",
          entry: "./paths.mjs",
          cost,
          timeoutMs,
        })),
      ],
    },
  };
  await writeFile(join(provider, "package.json"), JSON.stringify(manifest));
  if (executableChecks.length) {
    await writeFile(
      join(provider, "paths.mjs"),
      `
const paths = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
const hasPolicy = paths.includes("src/policy.js");
process.stdout.write(JSON.stringify({
  status: hasPolicy ? "FAIL" : "BLOCKED",
  summary: hasPolicy ? "Policy needs repair" : "Policy source was not selected",
  evidence: paths.join(", "),
}));
process.exitCode = 1;
`,
    );
  }
  const gitOptions = {
    cwd: root,
  };
  execFileSync("git", ["init", "--quiet"], gitOptions);
  execFileSync("git", ["add", "."], gitOptions);
  execFileSync(
    "git",
    ["-c", "user.name=Verifier Tests", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "baseline"],
    gitOptions,
  );
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: join(root, "agent"),
    OMP_VERIFIER_SEMANTIC_CACHE: cacheDirectory,
  };
  function run(args, input, envOverrides) {
    return spawnSync(process.execPath, [cliPath, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...env, ...envOverrides },
      input,
    });
  }
  return { root, cacheDirectory, run };
}

async function semanticCliFixture(t, { source } = {}) {
  const project = await createSemanticCliProject(t, { source });
  const automatic = ["automatic", "src/policy.js"];
  if (source !== undefined) {
    automatic.push("--max-source-bytes", "64000");
  }
  const prepared = project.run(automatic);
  assert.equal(prepared.status, 0, prepared.stderr);
  const result = JSON.parse(prepared.stdout)[0];
  assert.equal(result.status, "PENDING");
  return {
    ...project,
    request: result.reviewRequest,
  };
}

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
  const id = "publisher:alignment";
  assert.equal(run(["tier", "budget"]).status, 0);

  // Act
  const rejected = run(["verify", id, "--model", "advisor"]);
  const before = run(["verify", id]);
  const override = run(["verify", id, "--tier", "quality"]);
  const after = run(["verify", id]);

  // Assert
  assert.equal(rejected.status, 2);
  assert.equal(JSON.parse(before.stdout)[0].status, "SUPPRESSED");
  assert.equal(JSON.parse(override.stdout)[0].status, "PENDING");
  assert.equal(JSON.parse(after.stdout)[0].status, "SUPPRESSED");
  assert.equal(run(["tier", "balanced"]).status, 0);
  assert.equal(JSON.parse(run(["verify", "--worktree"]).stdout)[0].status, "SUPPRESSED");
  assert.equal(run(["tier", "quality"]).status, 0);
  assert.equal(JSON.parse(run(["verify", id]).stdout)[0].status, "PENDING");
});

test("when a manual text run prepares one semantic check, opens the evidence page instead of the summary", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t);

  // Act
  const pending = run(["verify", "publisher:alignment", "--tier", "quality", "--reporter", "text"]);

  // Assert
  assert.equal(pending.status, 0);
  assert.match(pending.stdout, /^Semantic review page\nReview state: PENDING\n/);
  assert.match(pending.stdout, /Request ID: [a-f0-9-]+\nPage index: 0 of 1/);
  assert.match(pending.stdout, /Next command: .* evaluate /);
  assert.doesNotMatch(pending.stdout, /Verifier · On demand|Check details/);
});

test("when a semantic rule has no cost, only Quality prepares a request", async (t) => {
  // Arrange
  const { run, cacheDirectory } = await createSemanticCliProject(t, { cost: undefined });
  await mkdir(cacheDirectory, { mode: 0o700 });
  const id = "publisher:alignment";

  // Act
  const budget = run(["verify", id, "--tier", "budget"]);
  const balanced = run(["verify", id, "--tier", "balanced"]);
  const beforeQuality = await readdir(cacheDirectory);
  const quality = run(["verify", id, "--tier", "quality"]);

  // Assert
  assert.equal(JSON.parse(budget.stdout)[0].status, "SUPPRESSED");
  assert.equal(JSON.parse(balanced.stdout)[0].status, "SUPPRESSED");
  assert.deepEqual(beforeQuality, []);
  const [result] = JSON.parse(quality.stdout);
  assert.equal(result.status, "PENDING");
  const request = JSON.parse(await readFile(result.reviewRequest.path, "utf8"));
  assert.equal(request.payload.check.id, id);
});

test("when only a low-cost semantic provider matches, fast defaults defer it without producing a verdict", async (t) => {
  // Arrange
  const { root, cacheDirectory, run } = await createSemanticCliProject(t, { cost: "low" });
  await mkdir(cacheDirectory, { mode: 0o700 });
  await writeFile(join(root, ".git/info/exclude"), "/tools/\n/agent/\n/private-cache/\n");
  const tools = join(root, "tools");
  await mkdir(tools);
  await writeFile(
    join(tools, "omp"),
    '#!/bin/sh\nprintf "Unexpected OMP launch\\n" > unexpected-reviewer.txt\nexit 1\n',
    { mode: 0o700 },
  );
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  await writeFile(join(root, "src/policy.js"), policySource.replace("<= 0", "< 1"));
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Verifier Tests",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "-am",
      "Change validation",
    ],
    { cwd: root },
  );
  const intent = await createRequestIntent({ sessionId: randomUUID(), prompt: "Review the published tip." });
  t.after(() => rm(dirname(intent.path), { recursive: true, force: true }));

  // Act
  const manual = run(["verify"]);
  const tipCommand = ["automatic", "--base", base, "--request", intent.handle];
  const tip = run(tipCommand);
  const managedTip = run([...tipCommand, "--model", "advisor"], undefined, {
    PATH: [tools, process.env.PATH].join(delimiter),
  });

  // Assert
  for (const result of [manual, tip, managedTip]) {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout).map(({ id, status }) => [id, status]),
      [["publisher:alignment", "SUPPRESSED"]],
    );
  }
  assert.deepEqual(await readdir(cacheDirectory), []);
  await assert.rejects(readFile(join(root, "unexpected-reviewer.txt")), { code: "ENOENT" });

  const quality = run(["verify", "--tier", "quality"]);
  assert.equal(quality.status, 0, quality.stderr);
  const [selected] = JSON.parse(quality.stdout);
  assert.equal(selected.status, "PENDING");
  assert.equal(selected.reviewRequest.scope.maxSourceBytes, 64_000);
});

for (const [selection, args] of [
  ["quality", ["verify", "publisher:alignment", "--tier", "quality"]],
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
  const result = run(["verify", "publisher:alignment", "--tier", "balanced"]);

  // Assert
  assert.equal(JSON.parse(result.stdout)[0].status, "SUPPRESSED");
});

test("when a clean file matches a low-cost semantic rule, run prepares evidence for that file only", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t, { cost: "low" });

  // Act
  const result = run(["run", "src/policy.js"]);

  // Assert
  const [review] = JSON.parse(result.stdout);
  assert.equal(review.status, "PENDING", result.stdout);
  assert.deepEqual(review.scope.changedPaths, ["src/policy.js"]);
});

test("when no tier or check is selected, runs bounded executable providers on changed files without preparing a review", async (t) => {
  // Arrange
  const { root, run, cacheDirectory } = await createSemanticCliProject(t, {
    cost: "low",
    executableChecks: [
      { name: "medium", cost: "medium", timeoutMs: 120_000 },
      { name: "unlabeled" },
      { name: "expensive", cost: "high" },
      { name: "slow", cost: "low", timeoutMs: 120_001 },
    ],
  });
  await mkdir(cacheDirectory, { mode: 0o700 });
  await writeFile(join(root, "src/policy.js"), policySource.replace("<= 0", "< 0"));

  // Act
  const balanced = run(["verify", "--worktree"]);

  // Assert
  assert.equal(balanced.status, 1, balanced.stderr);
  const results = JSON.parse(balanced.stdout);
  for (const name of ["medium", "unlabeled"]) {
    const result = results.find(({ id }) => id === `publisher:${name}`);
    assert.deepEqual([result.status, result.evidence], ["FAIL", "src/policy.js"]);
  }
  for (const name of ["alignment", "expensive"]) {
    assert.equal(results.find(({ id }) => id === `publisher:${name}`).status, "SUPPRESSED");
  }
  const slow = results.find(({ id }) => id === "publisher:slow");
  assert.equal(slow.status, "BLOCKED");
  assert.match(slow.evidence, /timeoutMs must be an integer between 1 and 120000/);
  assert.deepEqual(await readdir(cacheDirectory), []);
});

test("when a clean local checkout has no change scope, Balanced reports no applicable work", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t, { executableChecks: [{ name: "medium", cost: "medium" }] });

  // Act
  const balanced = run(["verify", "--worktree", "--tier", "balanced"]);

  // Assert
  assert.equal(balanced.status, 0, balanced.stderr);
  assert.equal(JSON.parse(balanced.stdout).find(({ id }) => id === "publisher:medium").status, "N/A");
});

test("when no Balanced check is named, rejects an explicit model", async (t) => {
  // Arrange
  const { run } = await createSemanticCliProject(t, { cost: "low" });

  // Act
  const result = run(["verify", "--tier", "balanced", "--model", "advisor"]);

  // Assert
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Balanced verification requires a named check with --model/);
});

test("when Budget is selected, explicit model dispatch is rejected", () => {
  // Arrange
  const args = [cliPath, "run", "--tier", "budget", "--model", "advisor"];

  // Act
  const result = spawnSync(process.execPath, args, { encoding: "utf8" });

  // Assert
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Budget verification cannot use --model/);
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

test("when the user waives a pending semantic assessment, review leaves the saved evidence intact", async (t) => {
  // Arrange
  const fixture = await semanticCliFixture(t);
  const before = await cacheSnapshot(fixture.cacheDirectory);
  const authority = await openRequestWaiverAuthority();
  t.after(authority.close);
  const intent = await createRequestIntent({
    sessionId: randomUUID(),
    prompt: "/verifier waive publisher:alignment",
    waiver: "publisher:alignment",
    waiverAuthorityId: authority.id,
  });
  t.after(() =>
    rm(dirname(intent.path), {
      recursive: true,
      force: true,
    }),
  );

  // Act
  const result = fixture.run([
    "review",
    fixture.request.path,
    "--resume",
    "--reporter",
    "text",
    "--request",
    intent.handle,
  ]);

  // Assert
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^WAIVED publisher:alignment\n\s*Verification waived by user/);
  assert.deepEqual(await cacheSnapshot(fixture.cacheDirectory), before);
});
