import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cliPath = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));

async function reporterFixture(t, { includeBlockedCheck = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-reporters-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageDirectory = join(root, "plugins", "node_modules", "publisher");
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(
    join(root, "plugins", "package.json"),
    JSON.stringify({
      name: "omp-plugins",
      dependencies: { publisher: "1.0.0" },
    }),
  );
  await writeFile(
    join(packageDirectory, "package.json"),
    JSON.stringify({
      name: "publisher",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: "publisher:alignment",
            label: "Alignment",
            description: "Check ordered comments",
            entry: "./alignment.mjs",
            executionScope: "changed-files",
            pathTriggers: ["**/*.test.ts"],
          },
          {
            id: "publisher:pass",
            label: "Passing check",
            description: "Already meets Gold",
            entry: "./pass.mjs",
            executionScope: "changed-files",
            pathTriggers: ["**/*.test.ts"],
          },
          ...(includeBlockedCheck
            ? [
                {
                  id: "publisher:blocked",
                  label: "Unavailable check",
                  description: "Cannot run without its provider entry",
                  entry: "./missing.mjs",
                  executionScope: "changed-files",
                  pathTriggers: ["**/*.test.ts"],
                },
              ]
            : []),
        ],
      },
    }),
  );
  await writeFile(
    join(packageDirectory, "alignment.mjs"),
    `
process.stdout.write(JSON.stringify({
  status: "FAIL",
  summary: "1 test-alignment violation found.",
  evidence: "tests/downloads.test.ts:169: missing ordered comments\\nExpected Arrange, Act, Assert.",
  nextCheck: "Add ordered comments.",
}));
process.exitCode = 1;
`,
  );
  await writeFile(
    join(packageDirectory, "pass.mjs"),
    'process.stdout.write(JSON.stringify({ status: "PASS", summary: "Gold met." }));\n',
  );
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  await writeFile(join(root, ".git", "info", "exclude"), "/plugins/\n/agent/\n");
  return {
    root,
    run: (args) =>
      spawnSync(process.execPath, [cliPath, ...args], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent") },
      }),
  };
}

function commitFixtureFiles(root, ...paths) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("add", "--", ...paths);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture commit");
  return git("rev-parse", "HEAD");
}

test("when verifying the latest commit without a PR, excludes earlier commits and unrelated draft files", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "older.test.ts"), "export const older = 1;\n");
  commitFixtureFiles(root, "older.test.ts");
  await writeFile(join(root, "latest.test.ts"), "export const latest = 2;\n");
  const head = commitFixtureFiles(root, "latest.test.ts");
  await writeFile(join(root, "uncommitted.test.ts"), "export const draft = 3;\n");

  // Act
  const result = run(["run", "latest"]);
  const text = run(["run", "latest", "--reporter", "text"]);

  // Assert
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).map(({ id, scope }) => [id, scope.headCommit, scope.changedPaths]),
    [
      ["publisher:alignment", head, ["latest.test.ts"]],
      ["publisher:pass", head, ["latest.test.ts"]],
    ],
  );
  assert.ok(text.stdout.includes(`Commit   ${head.slice(0, 12)}`));
});

test("when HEAD is the first commit, checks the files added in that commit", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "initial.test.ts"), "export const initial = 1;\n");
  const head = commitFixtureFiles(root, "initial.test.ts");

  // Act
  const result = run(["run"]);

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const [finding] = JSON.parse(result.stdout);
  assert.equal(finding.id, "publisher:alignment");
  assert.equal(finding.scope.headCommit, head);
  assert.deepEqual(finding.scope.changedPaths, ["initial.test.ts"]);
});

test("when a committed file has draft edits, runs against the draft unless latest is requested", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "draft.test.ts"), "export const before = 1;\n");
  commitFixtureFiles(root, "draft.test.ts");
  await writeFile(join(root, "draft.test.ts"), "export const after = 2;\n");

  // Act
  const committed = run(["run", "latest"]);
  const draft = run(["run"]);

  // Assert
  const [finding] = JSON.parse(committed.stdout);
  assert.equal(finding.status, "FAIL");
  assert.equal(finding.scope.reviewScope, "commit");
  const results = JSON.parse(draft.stdout);
  assert.deepEqual(
    results.map(({ id, status }) => [id, status]),
    [
      ["publisher:alignment", "FAIL"],
      ["publisher:pass", "PASS"],
    ],
  );
  assert.equal(results[0].scope.headCommit, undefined);
  assert.deepEqual(results[0].scope.changedPaths, ["draft.test.ts"]);
});

test("when running Quality against a clean worktree, does not run checks against the commit", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "committed.test.ts"), "export const committed = 1;\n");
  commitFixtureFiles(root, "committed.test.ts");

  // Act
  const result = run(["run", "--worktree", "--tier", "quality"]);

  // Assert
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const [finding] = JSON.parse(result.stdout);
  assert.equal(finding.status, "N/A");
  assert.equal(finding.scope.headCommit, undefined);
  assert.deepEqual(finding.scope.changedPaths, []);
});

test("when the checkout has no commits, does not mistake untracked code for commit evidence", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "draft.test.ts"), "export const draft = 1;\n");

  // Act
  const result = run(["run"]);

  // Assert
  assert.equal(result.status, 1);
  const [finding] = JSON.parse(result.stdout);
  assert.equal(finding.status, "FAIL");
  assert.deepEqual(finding.scope.changedPaths, ["draft.test.ts"]);
  assert.equal(finding.scope.headCommit, undefined);
});

test("when a hash names an older commit, the rule reads that revision without changing the checkout", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  const file = join(root, "version.test.ts");
  await writeFile(file, "first");
  const first = commitFixtureFiles(root, "version.test.ts");
  await writeFile(file, "second");
  const second = commitFixtureFiles(root, "version.test.ts");
  await writeFile(
    join(root, "plugins/node_modules/publisher/pass.mjs"),
    `import { readFileSync } from "node:fs";
console.log(JSON.stringify({status:"PASS",summary:readFileSync("version.test.ts", "utf8")}));`,
  );

  // Act
  const result = run(["run", first.slice(0, 12), "--rule=publisher:pass"]);

  // Assert
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).map(({ summary, scope }) => [summary, scope.headCommit]),
    [["first", first]],
  );
  assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(), second);
});

test("when a clean file is named, only the requested rule checks it despite unrelated drafts", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "selected file.test.ts"), "export const value = 1;\n");
  commitFixtureFiles(root, "selected file.test.ts");
  await writeFile(join(root, "other.test.ts"), "export const other = 2;\n");

  // Act
  const result = run(["run", "--rule=publisher:pass", "selected file.test.ts"]);

  // Assert
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).map(({ id, scope }) => [id, scope.changedPaths]),
    [["publisher:pass", ["selected file.test.ts"]]],
  );
});

test("when drafts are staged, unstaged and untracked, the default includes each path once", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "a.test.ts"), "initial");
  commitFixtureFiles(root, "a.test.ts");
  await writeFile(join(root, "a.test.ts"), "unstaged");
  await writeFile(join(root, "b.test.ts"), "staged");
  execFileSync("git", ["add", "b.test.ts"], { cwd: root });
  await writeFile(join(root, "c.test.ts"), "untracked");

  // Act
  const result = run(["run"]);

  // Assert
  const [finding] = JSON.parse(result.stdout);
  assert.deepEqual(finding.scope.changedPaths.sort(), ["a.test.ts", "b.test.ts", "c.test.ts"]);
  assert.equal(finding.scope.headCommit, undefined);
});

test("when the rule or file does not exist, reports a blocker instead of checking another target", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "draft.test.ts"), "draft");

  // Act
  const missingRule = run(["run", "--rule=publisher:absent", "draft.test.ts"]);
  const missingPath = run(["run", "missing.test.ts"]);

  // Assert
  assert.equal(JSON.parse(missingRule.stdout)[0].status, "BLOCKED");
  assert.equal(JSON.parse(missingPath.stdout)[0].status, "BLOCKED");
});

test("when automatic checks return mixed results, advisor text contains only actionable failure evidence", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);

  // Act
  const result = run(["automatic", "tests/downloads.test.ts", "--reporter", "text", "--failures-only"]);

  // Assert
  assert.equal(result.status, 1);
  assert.equal(
    result.stdout,
    `FAIL publisher:alignment
  1 test-alignment violation found.
  Scope: changed-files; provider-owned; checkout ${root}
  Evidence: tests/downloads.test.ts:169: missing ordered comments
  Expected Arrange, Act, Assert.
  Next check: Add ordered comments.
`,
  );
});

test("when JSON reporting is selected, automatic metadata and successful results remain available", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);

  // Act
  const result = run(["automatic", "tests/downloads.test.ts", "--reporter", "json"]);

  // Assert
  assert.equal(result.status, 1);
  assert.deepEqual(JSON.parse(result.stdout), [
    {
      id: "publisher:alignment",
      status: "FAIL",
      summary: "1 test-alignment violation found.",
      evidence: "tests/downloads.test.ts:169: missing ordered comments\nExpected Arrange, Act, Assert.",
      nextCheck: "Add ordered comments.",
      matches: [{ path: "tests/downloads.test.ts", trigger: "**/*.test.ts" }],
      scope: {
        mode: "changed-files",
        attribution: "provider-owned",
        repositoryRoot: root,
        changedPaths: ["tests/downloads.test.ts"],
      },
    },
    {
      id: "publisher:pass",
      status: "PASS",
      summary: "Gold met.",
      matches: [{ path: "tests/downloads.test.ts", trigger: "**/*.test.ts" }],
      scope: {
        mode: "changed-files",
        attribution: "provider-owned",
        repositoryRoot: root,
        changedPaths: ["tests/downloads.test.ts"],
      },
    },
  ]);
});

test("when a manual run has mixed outcomes, lists checks before evidence and counts each outcome separately", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t, { includeBlockedCheck: true });
  await writeFile(join(root, "draft.test.ts"), "export const draft = true;\n");
  const args = ["run", "draft.test.ts", "--tier", "quality"];

  // Act
  const full = run([...args, "--reporter", "text"]);
  const filtered = run([...args, "--reporter", "text", "--failures-only"]);
  const json = run([...args, "--reporter", "json"]);

  // Assert
  assert.equal(full.status, 1);
  assert.match(full.stdout, /^Verifier · On demand · Quality/m);
  assert.match(
    full.stdout,
    /× FAIL Alignment \(publisher:alignment\)\n✓ PASS Passing check \(publisher:pass\) — Gold met\.\n! BLOCKED Unavailable check \(publisher:blocked\)\n\nCheck details/,
  );
  assert.match(
    full.stdout,
    /Evidence: tests\/downloads\.test\.ts:169: missing ordered comments\n {2}Expected Arrange, Act, Assert\./,
  );
  assert.match(full.stdout, /Checks +1 failed \| 1 blocked \| 1 passed \(3\)\nDuration +\d/);
  assert.doesNotMatch(filtered.stdout, /publisher:pass|1 passed/);
  assert.match(filtered.stdout, /Shown +1 failed \| 1 blocked \(2\)/);
  assert.deepEqual(
    JSON.parse(json.stdout).map(({ id, status, label }) => [id, status, label]),
    [
      ["publisher:alignment", "FAIL", undefined],
      ["publisher:pass", "PASS", undefined],
      ["publisher:blocked", "BLOCKED", undefined],
    ],
  );
});

test("when the selected check passes, failure-only text is silent", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "draft.test.ts"), "export const draft = true;\n");

  // Act
  const result = run(["run", "draft.test.ts", "--rule", "publisher:pass", "--reporter", "text", "--failures-only"]);

  // Assert
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
});

test("when no check applies, failure-only text is silent", async (t) => {
  // Arrange
  const { run } = await reporterFixture(t);

  // Act
  const result = run(["automatic", "README.md", "--reporter", "text", "--failures-only"]);

  // Assert
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
});

test("when a named check is unavailable, text reports BLOCKED instead of success", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "draft.test.ts"), "export const draft = true;\n");

  // Act
  const result = run(["run", "draft.test.ts", "--rule", "publisher:missing", "--reporter", "text", "--failures-only"]);

  // Assert
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^Verifier · On demand · Balanced\n\n! BLOCKED publisher:missing\n/);
  assert.match(result.stdout, /Verification check is not installed\n\n {3}Shown {2}1 blocked \(1\)/);
});

test("when a reporter is misspelled, the CLI rejects it instead of silently using JSON", async (t) => {
  // Arrange
  const { run } = await reporterFixture(t);

  // Act
  const result = run(["run", "--reporter", "typo"]);

  // Assert
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
});
