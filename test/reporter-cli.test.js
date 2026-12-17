import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cliPath = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));

async function reporterFixture(t) {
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
  const result = run(["verify"]);
  const text = run(["verify", "--reporter", "text"]);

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
  const result = run(["verify"]);

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const [finding] = JSON.parse(result.stdout);
  assert.equal(finding.id, "publisher:alignment");
  assert.equal(finding.scope.headCommit, head);
  assert.deepEqual(finding.scope.changedPaths, ["initial.test.ts"]);
});

test("when a committed path has draft edits, blocks commit verification and accepts explicit worktree verification", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "draft.test.ts"), "export const before = 1;\n");
  commitFixtureFiles(root, "draft.test.ts");
  await writeFile(join(root, "draft.test.ts"), "export const after = 2;\n");

  // Act
  const committed = run(["verify"]);
  const draft = run(["verify", "--worktree"]);

  // Assert
  assert.equal(committed.status, 1);
  const [blocker] = JSON.parse(committed.stdout);
  assert.equal(blocker.id, "verifier:commit");
  assert.equal(blocker.status, "BLOCKED");
  assert.match(blocker.evidence, /draft\.test\.ts/);
  assert.equal(JSON.parse(draft.stdout).find(({ id }) => id === "publisher:alignment")?.status, "FAIL");
});

test("when running Quality against a clean worktree, does not run checks against the commit", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, ".git", "info", "exclude"), "/plugins/\n/agent/\n");
  await writeFile(join(root, "committed.test.ts"), "export const committed = 1;\n");
  commitFixtureFiles(root, "committed.test.ts");

  // Act
  const result = run(["verify", "--worktree", "--tier", "quality"]);

  // Assert
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const results = JSON.parse(result.stdout);
  assert.equal(results.find(({ id }) => id === "publisher:alignment")?.status, "N/A");
});

test("when the checkout has no commits, does not mistake untracked code for commit evidence", async (t) => {
  // Arrange
  const { root, run } = await reporterFixture(t);
  await writeFile(join(root, "draft.test.ts"), "export const draft = 1;\n");

  // Act
  const result = run(["verify"]);

  // Assert
  assert.equal(result.status, 1);
  const [blocker] = JSON.parse(result.stdout);
  assert.equal(blocker.status, "BLOCKED");
  assert.equal(blocker.id, "verifier:commit");
  assert.match(blocker.nextCheck, /--worktree/);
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
  const { run } = await reporterFixture(t);
  const args = ["verify", "publisher:pass", "publisher:alignment", "publisher:missing", "--tier", "quality"];

  // Act
  const full = run([...args, "--reporter", "text"]);
  const filtered = run([...args, "--reporter", "text", "--failures-only"]);
  const json = run([...args, "--reporter", "json"]);

  // Assert
  assert.equal(full.status, 1);
  assert.match(full.stdout, /^Verifier · On demand · Quality/m);
  assert.match(
    full.stdout,
    /! BLOCKED publisher:missing\n✓ PASS Passing check \(publisher:pass\) — Gold met\.\n× FAIL Alignment \(publisher:alignment\)\n\nCheck details/,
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
      ["publisher:missing", "BLOCKED", undefined],
      ["publisher:pass", "PASS", undefined],
      ["publisher:alignment", "FAIL", undefined],
    ],
  );
});

test("when the selected check passes, failure-only text is silent", async (t) => {
  // Arrange
  const { run } = await reporterFixture(t);

  // Act
  const result = run(["verify", "publisher:pass", "--reporter", "text", "--failures-only"]);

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
  const { run } = await reporterFixture(t);

  // Act
  const result = run(["verify", "publisher:missing", "--reporter", "text", "--failures-only"]);

  // Assert
  assert.equal(result.status, 1);
  assert.match(result.stdout, /^Verifier · On demand · Balanced\n\n! BLOCKED publisher:missing\n/);
  assert.match(result.stdout, /Verification check is not installed\n\n {3}Shown {2}1 blocked \(1\)/);
});

test("when a reporter is misspelled, the CLI rejects it instead of silently using JSON", async (t) => {
  // Arrange
  const { run } = await reporterFixture(t);

  // Act
  const result = run(["verify", "--reporter", "typo"]);

  // Assert
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
});
