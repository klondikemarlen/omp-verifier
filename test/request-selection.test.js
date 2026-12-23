import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runAutomaticVerification } from "#root/omp-plugin/verifications.js";

const REPOSITORY_ROOT = process.cwd();
const CLI = join(REPOSITORY_ROOT, "bin/omp-verifier.js");

async function fixture(t, { optionalExecutionScope, requiredExecutionScope, additionalChecks = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "verifier-request-selection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "project");
  const plugins = join(root, "plugins");
  const provider = join(plugins, "node_modules", "publisher");
  await mkdir(project);
  await mkdir(provider, { recursive: true });
  await writeFile(
    join(provider, "package.json"),
    JSON.stringify({
      name: "publisher",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: "publisher:optional",
            label: "Optional",
            description: "Optional source check",
            pathTriggers: ["**/*.js"],
            entry: "./optional.mjs",
            cost: "low",
            executionScope: optionalExecutionScope,
          },
          {
            id: "publisher:required",
            label: "Required",
            description: "Required source check",
            entry: "./required.mjs",
            executionScope: requiredExecutionScope,
          },
          ...additionalChecks,
        ],
      },
    }),
  );
  for (const name of ["optional", "required"]) {
    await writeFile(
      join(provider, `${name}.mjs`),
      `import { appendFileSync } from 'node:fs';\nappendFileSync('executed.txt', '${name}\\n');\nconsole.log(JSON.stringify({ status: 'FAIL', summary: '${name} violation' }));\n`,
    );
  }
  await writeFile(join(project, "source.js"), "export const value = 1;\n");
  execFileSync("git", ["init", "--quiet"], { cwd: project });
  const run = (...args) =>
    spawnSync(process.execPath, [CLI, ...args], {
      cwd: project,
      env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent") },
      encoding: "utf8",
    });
  return { project, plugins, provider, run };
}

function commitSources(cwd, message, paths = ["source.js"]) {
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Provider scope fixture",
        "-c",
        "user.email=provider-scope@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  git("add", ...paths);
  git("commit", "--quiet", "-m", message);
  return git("rev-parse", "HEAD");
}

test("when an automatic audit selects changed source, missing required providers are reported alongside executable findings", async (t) => {
  // Arrange
  const { project, run } = await fixture(t);
  await writeFile(
    join(project, ".omp-verifier.json"),
    JSON.stringify({
      requirements: [
        { id: "publisher:required", path: "**/*.js" },
        { id: "publisher:missing", path: "**/*.js" },
      ],
    }),
  );

  // Act
  const result = run("automatic", "source.js");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const checks = JSON.parse(result.stdout);
  const optional = checks.find(({ id }) => id === "publisher:optional");
  assert.equal(optional.status, "FAIL");
  assert.deepEqual(
    checks.filter(({ id }) => id !== optional.id),
    [
      {
        id: "publisher:missing",
        status: "BLOCKED",
        summary: "Required verification provider is not installed",
        evidence: "Declared requirement applies to source.js; no installed manifest provides publisher:missing.",
        matches: [{ path: "source.js", trigger: "**/*.js" }],
      },
      {
        id: "publisher:required",
        status: "FAIL",
        summary: "required violation",
        matches: [{ path: "source.js", trigger: "**/*.js" }],
        scope: {
          mode: "changed-files",
          attribution: "provider-owned",
          repositoryRoot: project,
          changedPaths: ["source.js"],
        },
      },
    ],
  );
  const executions = await readFile(join(project, "executed.txt"), "utf8");
  assert.deepEqual(executions.trim().split("\n").sort(), ["optional", "required"]);
});

test("when full verification omits its scope, only stderr explains how to verify the PR", async (t) => {
  // Arrange
  const { run } = await fixture(t);

  // Act
  const full = run("automatic", "--full");
  const background = run("automatic");
  const unmatched = run("automatic", "notes.txt", "--full");

  // Assert
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(JSON.parse(full.stdout), []);
  assert.match(full.stderr, /no verdict/i);
  assert.match(full.stderr, /--base <ref>/);
  for (const quiet of [background, unmatched]) {
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.deepEqual(JSON.parse(quiet.stdout), []);
    assert.equal(quiet.stderr, "");
  }
});

test("when PR verification selects broader executables, neither ordinary nor full execution launches them", async (t) => {
  // Arrange
  const { project, run } = await fixture(t, {
    optionalExecutionScope: "changed-files",
    requiredExecutionScope: "whole-project",
  });
  const base = commitSources(project, "Baseline");
  await writeFile(join(project, "source.js"), "export const value = 2;\n");
  await writeFile(join(project, "unrequired.js"), "export const other = true;\n");
  commitSources(project, "PR change", ["source.js", "unrequired.js"]);

  const requirements = [
    { id: "publisher:optional", path: "source.js" },
    { id: "publisher:required", path: "source.js" },
  ];
  const policyPath = join(project, ".omp-verifier.json");
  await writeFile(policyPath, JSON.stringify({ requirements }));
  const scope = ["automatic", "--base", base];

  // Act / Assert
  for (const result of [run(...scope), run(...scope, "--full")]) {
    assert.equal(result.status, 1, result.stderr);
    const results = JSON.parse(result.stdout);
    assert.equal(results.length, 3);
    const [optional, optionalRequiredPath, required] = results;
    assert.deepEqual([optional.id, optional.status], ["publisher:optional", "SUPPRESSED"]);
    assert.match(optional.evidence, /executionScope: "changed-lines"; .*"changed-files"/);
    assert.deepEqual(optional.matches, [{ path: "unrequired.js", trigger: "**/*.js" }]);
    assert.deepEqual([optionalRequiredPath.id, optionalRequiredPath.status], ["publisher:optional", "BLOCKED"]);
    assert.match(optionalRequiredPath.evidence, /executionScope: "changed-lines"; .*"changed-files"/);
    assert.deepEqual(optionalRequiredPath.matches, [{ path: "source.js", trigger: "**/*.js" }]);
    assert.deepEqual([required.id, required.status], ["publisher:required", "BLOCKED"]);
    assert.match(required.evidence, /executionScope: "changed-lines"; .*"whole-project"/);
    assert.deepEqual(required.matches, [{ path: "source.js", trigger: "source.js" }]);
  }

  // A real project suppression takes precedence over the incompatible-scope blocker.
  await writeFile(
    policyPath,
    JSON.stringify({
      requirements,
      suppressions: requirements.map((requirement) => ({
        ...requirement,
        reason: "The retained project policy exempts this migration.",
      })),
    }),
  );
  const suppressed = run(...scope);
  assert.equal(suppressed.status, 0, suppressed.stderr);
  const [exemptOptional, skipped, exemptRequired] = JSON.parse(suppressed.stdout);
  assert.equal(skipped.status, "SUPPRESSED");
  for (const exempt of [exemptOptional, exemptRequired]) {
    assert.equal(exempt.status, "SUPPRESSED");
    assert.match(exempt.evidence, /The retained project policy exempts this migration/);
  }
  await assert.rejects(readFile(join(project, "executed.txt")), { code: "ENOENT" });
});

test("when final review only selects suppressed checks, reports a scope-bound blocker instead of silent success", async (t) => {
  // Arrange
  const { project, run } = await fixture(t, { optionalExecutionScope: "changed-files" });
  const base = commitSources(project, "Baseline");
  await writeFile(join(project, "source.js"), "export const value = 2;\n");
  const head = commitSources(project, "Proposed change");
  const args = ["automatic", "--base", base, "--final-review"];

  // Act
  const text = run(...args, "--reporter", "text", "--failures-only");
  const json = run(...args);
  const tip = run("automatic", "--base", base, "--failures-only", "--reporter", "text");
  const retained = run("timings", "--explain", head);
  const unrelated = run("timings", "--explain", base);

  // Assert
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stdout, /BLOCKED verifier:final-review\n {2}No assessable checks for this final review/);
  assert.match(text.stdout, /No cumulative verdict was produced/);
  assert.equal(json.status, 1, json.stderr);
  const results = JSON.parse(json.stdout);
  assert.deepEqual(
    results.map(({ id, status }) => [id, status]),
    [
      ["publisher:optional", "SUPPRESSED"],
      ["verifier:final-review", "BLOCKED"],
    ],
  );
  assert.deepEqual(
    [results[1].scope.reviewScope, results[1].scope.baseCommit, results[1].scope.headCommit],
    ["final", base, head],
  );
  assert.equal(tip.status, 0, tip.stderr);
  assert.equal(tip.stdout, "");
  assert.equal(retained.status, 0, retained.stderr);
  const [retainedCheck] = JSON.parse(retained.stdout).checks;
  assert.equal(retainedCheck.checkId, "verifier:final-review");
  for (const { status, requestId, finalReview } of retainedCheck.invocations) {
    assert.equal(status, "BLOCKED");
    assert.equal(requestId, null);
    assert.deepEqual(finalReview, { headCommit: head, baseCommit: base, comparisonCommit: base });
  }
  assert.equal(retainedCheck.invocations.length, 2);
  assert.deepEqual(JSON.parse(unrelated.stdout).checks, []);
  await assert.rejects(readFile(join(project, "executed.txt")), { code: "ENOENT" });
});

test("when no checks match the cumulative diff, reports no verdict for that diff", async (t) => {
  // Arrange
  const { project, run } = await fixture(t);
  const base = commitSources(project, "Baseline");
  await writeFile(join(project, "Gemfile.lock"), "BUNDLED WITH\n   2.6.9\n");
  commitSources(project, "Lockfile change", ["Gemfile.lock"]);

  // Act
  const result = run("automatic", "--base", base, "--final-review", "--failures-only");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const [{ status, evidence, scope }] = JSON.parse(result.stdout);
  assert.equal(status, "BLOCKED");
  assert.match(evidence, /No checks matched the captured changes/);
  assert.deepEqual(scope.changedPaths, ["Gemfile.lock"]);
});

test("when a required final review check cannot run, preserves the specific blocker without a no-checks result", async (t) => {
  // Arrange
  const { project, run } = await fixture(t, { optionalExecutionScope: "changed-files" });
  const base = commitSources(project, "Baseline");
  await writeFile(join(project, "source.js"), "export const value = 2;\n");
  await writeFile(
    join(project, ".omp-verifier.json"),
    JSON.stringify({
      requirements: [{ id: "publisher:optional", path: "source.js" }],
    }),
  );
  commitSources(project, "Proposed change", ["source.js", ".omp-verifier.json"]);

  // Act
  const result = run("automatic", "--base", base, "--final-review", "--failures-only");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).map(({ id, status }) => [id, status]),
    [["publisher:optional", "BLOCKED"]],
  );
});

test("when a checkout has draft paths, tip review checks only the committed delivery", async (t) => {
  // Arrange
  const { project, provider, run } = await fixture(t, { optionalExecutionScope: "changed-lines" });
  const trackedPath = join(project, "tracked.js");
  await writeFile(trackedPath, "export const unchanged = true;\n");
  const base = commitSources(project, "Baseline", ["source.js", "tracked.js"]);
  await writeFile(join(project, "source.js"), "export const value = 2;\n");
  const head = commitSources(project, "PR change");
  await writeFile(trackedPath, "export const unsaved = true;\n");
  await writeFile(join(project, "untracked.js"), "export const draft = true;\n");
  await writeFile(
    join(provider, "optional.mjs"),
    `
const { wholeFilePaths } = JSON.parse(process.env.OMP_VERIFIER_PR_SCOPE);
const changedPaths = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
console.log(JSON.stringify({
  status: "PASS",
  summary: "Inspected selected source paths.",
  evidence: JSON.stringify({ changedPaths, wholeFilePaths }),
}));
`,
  );
  const delivery = ["automatic", "--base", base];

  // Act
  const tip = run(...delivery);
  await writeFile(join(project, "source.js"), "export const value = 3;\n");
  const dirtyDelivery = run(...delivery);

  // Assert
  assert.equal(tip.status, 0, tip.stderr);
  const [reviewed] = JSON.parse(tip.stdout);
  assert.equal(reviewed.status, "PASS");
  assert.equal(reviewed.scope.headCommit, head);
  assert.deepEqual(JSON.parse(reviewed.evidence), { changedPaths: ["source.js"], wholeFilePaths: [] });

  assert.equal(dirtyDelivery.status, 1, dirtyDelivery.stderr);
  const [overlayBlocker] = JSON.parse(dirtyDelivery.stdout);
  assert.equal(overlayBlocker.status, "BLOCKED");
  assert.match(overlayBlocker.evidence, /working source differs from committed delivery at source\.js/);
});

test("when a provider advertises manual selection, a run can select that rule alone", async (t) => {
  // Arrange
  const id = "publisher:manual";
  const { project, provider, run } = await fixture(t, {
    optionalExecutionScope: "changed-lines",
    additionalChecks: [
      {
        id,
        label: "Manual",
        description: "Intentionally selected check",
        cost: "low",
        recommendedUse: "manual",
        entry: "./manual.mjs",
        executionScope: "changed-lines",
        pathTriggers: ["**/*.js"],
      },
    ],
  });
  await writeFile(
    join(provider, "manual.mjs"),
    `
console.log(JSON.stringify({ status: "FAIL", summary: "Manual finding", evidence: process.env.OMP_VERIFIER_CHANGED_PATHS }));
`,
  );
  await writeFile(
    join(project, ".omp-verifier.json"),
    JSON.stringify({
      requirements: [{ id, path: "required.js" }],
    }),
  );
  commitSources(project, "Baseline", ["source.js", ".omp-verifier.json"]);
  await writeFile(join(project, "source.js"), "export const value = 2;\n");
  await writeFile(join(project, "required.js"), "export const required = true;\n");
  commitSources(project, "Change both paths", ["source.js", "required.js"]);

  // Act
  const catalog = JSON.parse(run("checks").stdout).checks;
  const result = run("run", "latest", "--rule", id, "--tier", "budget");

  // Assert
  assert.equal(catalog.find((check) => check.id === id).recommendedUse, "manual");
  assert.equal(catalog.find((check) => check.id === "publisher:optional").recommendedUse, undefined);
  assert.equal(result.status, 1, result.stderr);
  const checks = JSON.parse(result.stdout);
  assert.deepEqual(
    checks.map(({ id, status }) => [id, status]),
    [["publisher:manual", "FAIL"]],
  );
  assert.deepEqual(JSON.parse(checks[0].evidence).sort(), ["required.js", "source.js"]);
});

test("when a bounded executable ignores SIGTERM, a Balanced run does not accept its late result", async (t) => {
  // Arrange
  const { project, provider, run } = await fixture(t, {
    additionalChecks: [
      {
        id: "publisher:deadline",
        label: "Deadline",
        description: "An executable that does not stop on SIGTERM",
        cost: "low",
        entry: "./deadline.mjs",
        timeoutMs: 500,
      },
    ],
  });
  await writeFile(
    join(provider, "deadline.mjs"),
    `
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => writeFileSync("soft-timeout.txt", "Provider is still running."));
await new Promise(resolve => setTimeout(resolve, 1500));
console.log(JSON.stringify({ status: "PASS", summary: "Reported after the deadline." }));
`,
  );

  // Act
  const result = run("run", "source.js", "--rule", "publisher:deadline");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const check = JSON.parse(result.stdout).find(({ id }) => id === "publisher:deadline");
  assert.equal(check.status, "BLOCKED");
  assert.match(check.summary, /timed out/);
  await assert.rejects(readFile(join(project, "soft-timeout.txt")), { code: "ENOENT" });
});

test("when full verification uses a larger lint budget, it reruns lint alongside other selected checks", async (t) => {
  // Arrange
  const { project, plugins, provider, run } = await fixture(t);
  await symlink(REPOSITORY_ROOT, join(plugins, "node_modules", "omp-verifier"), "dir");
  await writeFile(
    join(plugins, "package.json"),
    JSON.stringify({
      name: "omp-plugins",
      dependencies: {
        publisher: "1.0.0",
        "omp-verifier": "*",
      },
    }),
  );
  const eslint = join(REPOSITORY_ROOT, "node_modules", ".bin", "eslint");
  await writeFile(
    join(project, ".omp-verifier.json"),
    JSON.stringify({
      lint: {
        commands: {
          javascript: {
            tool: "eslint",
            command: [process.execPath, "lint-wrapper.mjs", eslint, "--no-fix", "--"],
            appendPaths: true,
          },
        },
      },
    }),
  );
  await writeFile(
    join(project, "eslint.config.mjs"),
    `
export default [{
  rules: {
    "no-unused-vars": "error",
  },
}];
`,
  );
  await writeFile(join(project, "unselected.js"), "const unused = true;\n");
  await writeFile(
    join(project, "lint-wrapper.mjs"),
    `
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";

const [command, ...args] = process.argv.slice(2);
await setTimeout(250);
const result = spawnSync(command, args, {
  stdio: "inherit",
});
if (result.status === 0) {
  appendFileSync("lint-completed.txt", args.at(-1) + "\\n");
}
process.exitCode = result.status ?? 2;
`,
  );
  await writeFile(
    join(provider, "optional.mjs"),
    `
import { appendFileSync } from "node:fs";

appendFileSync("executed.txt", "optional\\n");
console.log(JSON.stringify({
  status: "PASS",
  summary: "Independent source check completed",
}));
`,
  );
  const args = ["automatic", "source.js", "--full"];

  // Act
  const constrained = run(...args, "--lint-budget-ms", "1", "--progress");
  const recovered = run(...args, "--lint-budget-ms", "10000", "--progress");
  const defaultBudget = run(...args);

  // Assert
  assert.equal(constrained.status, 1, constrained.stderr);
  const constrainedChecks = JSON.parse(constrained.stdout);
  assert.equal(constrainedChecks.length, 2);
  assert.equal(constrainedChecks.find((check) => check.id === "publisher:optional")?.status, "PASS");
  const blockedLint = constrainedChecks.find((check) => check.id === "verifier:project-lint");
  assert.equal(blockedLint?.status, "BLOCKED");
  assert.match(blockedLint.summary, /Shared project lint budget of 1 ms expired; Never started: javascript \(\.\)/);
  assert.match(blockedLint.nextCheck, /automatic --full.*scope.*--lint-budget-ms/);
  assert.match(blockedLint.evidence, /\b1\s*ms\b/i);
  assert.match(blockedLint.lintVerdicts, /BLOCKED — lint did not complete · javascript \(\.\)/);
  assert.match(blockedLint.lintVerdicts, /Next: retry the same scope with a larger lint budget/);

  assert.match(constrained.stderr, /verifier:project-lint returned BLOCKED/);
  assert.match(recovered.stderr, /verifier:project-lint returned PASS/);
  for (const result of [constrained, recovered]) {
    assert.match(result.stderr, /verifier:project-lint started .*enforced timeout: \d+ ms/);
    assert.match(result.stderr, /coordinator finished/);
  }
  assert.equal(defaultBudget.stderr, "");

  for (const result of [recovered, defaultBudget]) {
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const checks = JSON.parse(result.stdout);
    assert.equal(checks.length, 2);
    assert.equal(checks.find((check) => check.id === "publisher:optional")?.status, "PASS");
    assert.equal(checks.find((check) => check.id === "verifier:project-lint")?.status, "PASS");
  }
  assert.equal(await readFile(join(project, "lint-completed.txt"), "utf8"), "source.js\nsource.js\n");
  assert.equal(await readFile(join(project, "executed.txt"), "utf8"), "optional\noptional\noptional\n");
});

test("when the automatic lint budget is out of range or lacks --full, no checks run", async (t) => {
  // Arrange
  const { project, run } = await fixture(t);
  const args = ["automatic", "source.js"];

  // Act
  const missingFull = run(...args, "--lint-budget-ms", "10000");
  const belowRange = run(...args, "--full", "--lint-budget-ms", "0");
  const aboveRange = run(...args, "--full", "--lint-budget-ms", "600001");

  // Assert
  for (const result of [missingFull, belowRange, aboveRange]) {
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--lint-budget-ms/);
  }
  await assert.rejects(readFile(join(project, "executed.txt")), {
    code: "ENOENT",
  });
});

test("when closeout evidence is missing, a combined automatic run still reports source findings", async (t) => {
  // Arrange
  const { project, run } = await fixture(t);

  // Act
  const result = run("automatic", "source.js", "--closeout", "unavailable.json");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const outcomes = JSON.parse(result.stdout).map(({ id, status }) => [id, status]);
  assert.deepEqual(outcomes, [
    ["publisher:optional", "FAIL"],
    ["verifier:resource-closeout", "BLOCKED"],
  ]);
  assert.equal(await readFile(join(project, "executed.txt"), "utf8"), "optional\n");
});

test("when a project requirement has no provider, it blocks unless a reasoned bounded suppression applies", async () => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-requirement-"));
  const packageDirectory = join(root, "plugins");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(join(root, "src", "example.js"), "export const example = true;\n");

  try {
    const projectConfigPath = join(root, ".omp-verifier.json");
    const requirements = [{ id: "publisher:required", path: "src/**" }];
    await writeFile(projectConfigPath, JSON.stringify({ requirements }));

    // Act
    const missingProvider = await runAutomaticVerification({
      cwd: root,
      repositoryRoot: root,
      changedPaths: ["src/example.js"],
      packageDirectory,
    });
    // Assert
    assert.equal(missingProvider.find((result) => result.id === "publisher:required").status, "BLOCKED");
    assert.match(
      missingProvider.find((result) => result.id === "publisher:required").summary,
      /provider is not installed/,
    );

    // Arrange
    await writeFile(
      projectConfigPath,
      JSON.stringify({
        requirements,
        suppressions: [
          { id: "publisher:required", path: "src/**", reason: "The owner approved this bounded migration window." },
          { id: "publisher:undeclared", path: "src/**", reason: "This id is not declared as a project requirement." },
        ],
      }),
    );
    // Act
    const suppressedProvider = await runAutomaticVerification({
      cwd: root,
      repositoryRoot: root,
      changedPaths: ["src/example.js"],
      packageDirectory,
    });
    // Assert
    assert.equal(suppressedProvider.find((result) => result.id === "publisher:required").status, "SUPPRESSED");
    assert.match(suppressedProvider.find((result) => result.id === "publisher:required").evidence, /owner approved/);
    assert.equal(suppressedProvider.find((result) => result.id === "publisher:undeclared").status, "BLOCKED");

    // Arrange
    const packagePath = join(packageDirectory, "publisher");
    await mkdir(packagePath, { recursive: true });
    await writeFile(
      join(packagePath, "package.json"),
      JSON.stringify({
        name: "publisher",
        omp: {
          extensions: ["./index.js"],
          verifications: [
            {
              id: "publisher:required",
              label: "Required project check",
              description: "Runs whenever project configuration requires it.",
              entry: "./required.mjs",
            },
          ],
        },
      }),
    );
    await writeFile(
      join(packagePath, "required.mjs"),
      'process.stdout.write(JSON.stringify({ status: "PASS", summary: "Required provider ran" }));\n',
    );
    await writeFile(projectConfigPath, JSON.stringify({ requirements }));

    // Act
    const installedProvider = await runAutomaticVerification({
      cwd: root,
      repositoryRoot: root,
      changedPaths: ["src/example.js"],
      packageDirectory,
    });
    // Assert
    assert.equal(installedProvider.find((result) => result.id === "publisher:required").status, "PASS");
    assert.deepEqual(installedProvider.find((result) => result.id === "publisher:required").matches, [
      { path: "src/example.js", trigger: "src/**" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
