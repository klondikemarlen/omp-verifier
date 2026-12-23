import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import verifierPlugin from "#root/omp-plugin/index.js";
import {
  runAutomaticVerification,
  runAutomaticVerificationForPaths,
  runVerificationCheck,
} from "#root/omp-plugin/verifications.js";

test("when OMP is the host executable, closeout reports the coordinator's receipt finding", async (context) => {
  // Arrange
  const agentDir = await mkdtemp(join(tmpdir(), "verifier-closeout-host-"));
  context.after(() =>
    rm(agentDir, {
      recursive: true,
      force: true,
    }),
  );
  let verifier;
  await verifierPlugin({
    pi: {
      getAgentDir: () => agentDir,
    },
    registerCommand(_name, command) {
      verifier = command;
    },
    on() {},
    setLabel() {},
    registerMessageRenderer() {},
  });
  const originalExecutable = process.execPath;
  context.after(() => {
    process.execPath = originalExecutable;
  });
  process.execPath = "not-a-node-interpreter";
  let message;
  const ctx = {
    cwd: agentDir,
    ui: {
      notify(text) {
        message = text;
      },
    },
  };

  // Act
  await verifier.handler("closeout verify missing.json", ctx);

  // Assert
  assert.match(message, /BLOCKED verifier:resource-closeout/);
  assert.match(message, /outside private closeout storage/);
});

test("when closeout prepares a receipt, the slash report shows its path without claiming PASS", async (context) => {
  // Arrange
  const agentDir = await mkdtemp(join(tmpdir(), "verifier-closeout-prepared-"));
  const storageRoot = join(agentDir, "tmp");
  await mkdir(storageRoot);
  const originalTmpDir = process.env.TMPDIR;
  process.env.TMPDIR = storageRoot;
  context.after(async () => {
    if (originalTmpDir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = originalTmpDir;
    }
    await rm(agentDir, { recursive: true, force: true });
  });
  const repositoryRoot = join(agentDir, "repo");
  execFileSync("git", ["init", "--quiet", repositoryRoot]);
  const path = join(repositoryRoot, "protected.txt");
  await writeFile(path, "Keep this file.\n");
  await writeFile(
    join(repositoryRoot, "declaration.json"),
    JSON.stringify({
      version: 1,
      taskId: "retain-configuration",
      repositoryRoot,
      authorization: "Inspect the isolated test fixture.",
      resources: [
        {
          id: "protected-file",
          kind: "path",
          path,
          disposition: "retained",
          ownership: "protected",
          ownershipEvidence: "Created by this test.",
          reason: "Keep the protected configuration.",
        },
      ],
    }),
  );
  let verifier;
  await verifierPlugin({
    pi: {
      getAgentDir: () => agentDir,
    },
    registerCommand(_name, command) {
      verifier = command;
    },
    on() {},
    setLabel() {},
    registerMessageRenderer() {},
  });
  let message;
  const ctx = {
    cwd: repositoryRoot,
    ui: {
      notify(text) {
        message = text;
      },
    },
  };

  // Act
  await verifier.handler("closeout prepare declaration.json", ctx);

  // Assert
  assert.match(message, /^Closeout receipt prepared; this is not PASS\./);
  const receipt = message.match(/^Receipt: (.+)$/m)?.[1];
  assert.ok(receipt?.startsWith(`${storageRoot}/`));
  assert.ok(message.includes(`/verifier closeout verify ${receipt}`));
});

test("when OMP has a non-Node executable, runs verification checks with Node", async () => {
  // Arrange
  const checkDirectory = await mkdtemp(join(tmpdir(), "omp-verifier-runtime-"));
  const checkPath = join(checkDirectory, "check.mjs");
  const originalExecutable = process.execPath;

  try {
    await writeFile(
      checkPath,
      'process.stdout.write(JSON.stringify({ status: "PASS", summary: "Node ran the check" }));\n',
    );

    const runtimeCheck = {
      id: "runtime:node",
      entryPath: checkPath,
      timeoutMs: 1_000,
    };
    process.execPath = "missing-omp-runtime";

    // Act
    const result = await runVerificationCheck(runtimeCheck, checkDirectory);

    // Assert
    assert.deepEqual(result, {
      id: "runtime:node",
      status: "PASS",
      summary: "Node ran the check",
    });
  } finally {
    process.execPath = originalExecutable;
    await rm(checkDirectory, { recursive: true, force: true });
  }
});

test("when no automatic checks are installed, automatic CLI emits an empty result", async () => {
  // Arrange
  const projectDirectory = await mkdtemp(join(tmpdir(), "omp-verifier-cli-"));
  const agentDirectory = join(projectDirectory, "agent");

  try {
    // Act
    const output = execFileSync(process.execPath, [join(process.cwd(), "bin", "omp-verifier.js"), "automatic"], {
      cwd: projectDirectory,
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory },
    });

    // Assert
    assert.deepEqual(JSON.parse(output), []);
  } finally {
    await rm(projectDirectory, { recursive: true, force: true });
  }
});

test("when automatic CLI receives explicit paths, ignores stale worktree paths unless explicitly requested", async () => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-cli-paths-"));
  const agentDirectory = join(root, "agent");
  const packageDirectory = join(root, "plugins", "node_modules", "publisher");
  const projectDirectory = join(root, "project");
  const runAutomatic = (paths) => {
    try {
      return {
        exitCode: 0,
        output: execFileSync(process.execPath, [join(process.cwd(), "bin", "omp-verifier.js"), "automatic", ...paths], {
          cwd: projectDirectory,
          encoding: "utf8",
          env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory },
        }),
      };
    } catch (error) {
      return { exitCode: error.status, output: error.stdout };
    }
  };

  try {
    await mkdir(join(projectDirectory, "src"), { recursive: true });
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(join(projectDirectory, "src", "stale.ts"), "export {};\n");
    for (const args of [
      ["init", "--quiet"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["add", "."],
      ["commit", "--quiet", "-m", "baseline"],
    ]) {
      execFileSync("git", args, { cwd: projectDirectory });
    }
    await writeFile(join(projectDirectory, "src", "stale.ts"), "export {};\n// stale\n");
    await writeFile(join(projectDirectory, "now.cwli"), "fields @message\n");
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
              id: "publisher:typescript",
              label: "TypeScript check",
              description: "Fails when selected",
              entry: "./check.mjs",
              pathTriggers: ["**/*.ts"],
            },
          ],
        },
      }),
    );
    await writeFile(
      join(packageDirectory, "check.mjs"),
      'process.stdout.write(JSON.stringify({ status: "FAIL", summary: "fixture failure" })); process.exitCode = 1;\n',
    );

    // Act
    const unrelated = runAutomatic(["now.cwli"]);
    await writeFile(join(projectDirectory, "src", "current.ts"), "export {};\n");
    const current = runAutomatic(["src/current.ts"]);
    const worktree = runAutomatic(["--worktree"]);

    // Assert
    assert.equal(unrelated.exitCode, 0);
    assert.deepEqual(JSON.parse(unrelated.output), []);
    assert.equal(current.exitCode, 1);
    assert.deepEqual(JSON.parse(current.output)[0].matches, [{ path: "src/current.ts", trigger: "**/*.ts" }]);
    assert.equal(
      JSON.parse(worktree.output)[0].matches.some((match) => match.path === "src/stale.ts"),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function baseScopeFixture(t, { executionScope = "changed-files" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-base-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDirectory = join(root, "project");
  const packageDirectory = join(root, "plugins", "node_modules", "publisher");
  await mkdir(projectDirectory);
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(join(root, "plugins", "package.json"), JSON.stringify({ dependencies: { publisher: "1.0.0" } }));
  await writeFile(
    join(packageDirectory, "package.json"),
    JSON.stringify({
      name: "publisher",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: "publisher:syntax",
            label: "Source syntax",
            description: "Checks the syntax of selected existing JavaScript sources",
            entry: "./check.mjs",
            executionScope,
            pathTriggers: ["**/*.js"],
          },
        ],
      },
    }),
  );
  await writeFile(
    join(packageDirectory, "check.mjs"),
    `
import { spawnSync } from "node:child_process";
import { access } from "node:fs/promises";
const violations = [];
let inspected = 0;
for (const path of JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS)) {
  try { await access(path); } catch (error) {
    if (error.code === "ENOENT") continue;
    throw error;
  }
  inspected += 1;
  const result = spawnSync(process.execPath, ["--check", path], { encoding: "utf8" });
  if (result.status !== 0) violations.push(path + ": " + result.stderr);
}
process.stdout.write(JSON.stringify({
  status: violations.length ? "FAIL" : inspected ? "PASS" : "N/A",
  summary: violations.length ? "Selected source has invalid syntax" : inspected ? "Selected source syntax is valid" : "No existing source applies",
  evidence: violations.join("\\n"),
}));
if (violations.length) process.exitCode = 1;
`,
  );
  const git = (...args) => execFileSync("git", args, { cwd: projectDirectory, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Scope fixture");
  const commit = (message) => {
    git("add", ".");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const run = (command, ...args) =>
    spawnSync(process.execPath, [join(process.cwd(), "bin/omp-verifier.js"), command, ...args], {
      cwd: projectDirectory,
      encoding: "utf8",
      env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent") },
    });
  return {
    projectDirectory,
    packageDirectory,
    git,
    commit,
    run,
  };
}

test("when a draft audit specifies a PR base, it checks earlier commits and selected drafts but excludes baseline failures", async (t) => {
  // Arrange
  const { projectDirectory, commit, run } = await baseScopeFixture(t);
  await writeFile(join(projectDirectory, "untouched.js"), "const invalid = ;\n");
  const base = commit("baseline");
  await writeFile(join(projectDirectory, "earlier.js"), "const invalid = ;\n");
  commit("earlier invalid PR change");
  await writeFile(join(projectDirectory, "later.js"), "export const later = true;\n");
  commit("later valid PR change");
  await writeFile(join(projectDirectory, "current.js"), "export const current = true;\n");
  await writeFile(join(projectDirectory, "unrelated-dirty.js"), "const invalid = ;\n");

  // Act
  const failing = run("automatic", "--base", base, "current.js");
  await writeFile(join(projectDirectory, "earlier.js"), "export const earlier = true;\n");
  const repaired = run("automatic", "--base", base, "current.js", "earlier.js");

  // Assert
  assert.equal(failing.status, 1);
  assert.match(JSON.parse(failing.stdout)[0].evidence, /earlier\.js/);
  assert.deepEqual(
    new Set(JSON.parse(failing.stdout)[0].matches),
    new Set([
      { path: "earlier.js", trigger: "**/*.js" },
      { path: "later.js", trigger: "**/*.js" },
      { path: "current.js", trigger: "**/*.js" },
    ]),
  );
  assert.equal(repaired.status, 0);
  assert.equal(JSON.parse(repaired.stdout)[0].status, "PASS");
});

test("when an executable opts into changed lines, it receives only selected hunks for each review mode", async (t) => {
  // Arrange
  const { projectDirectory, packageDirectory, git, commit } = await baseScopeFixture(t, {
    executionScope: "changed-lines",
  });
  const original = Array.from({ length: 16 }, (_, index) => `// stable source line ${index + 1}`);
  const writeSource = (path, lines) => writeFile(join(projectDirectory, path), `${lines.join("\n")}\n`);
  await writeSource("old.js", original);
  await writeSource("removed.js", ["// old first line", "// old second line"]);
  await writeSource("notes.txt", ["baseline"]);
  const mergeBase = commit("baseline");
  git("checkout", "--quiet", "-b", "upstream");
  await writeSource("upstream.txt", ["target advanced independently"]);
  const base = commit("target-only change");
  git("checkout", "--quiet", "main");
  const earlier = [...original];
  earlier[1] = "// earlier PR change";
  await writeSource("old.js", earlier);
  await writeSource("earlier.js", ["// added on an earlier commit"]);
  const parent = commit("earlier PR changes");
  await rename(join(projectDirectory, "old.js"), join(projectDirectory, "new.js"));
  const latest = [...earlier];
  latest[13] = "// latest PR change";
  await writeSource("new.js", latest);
  await rm(join(projectDirectory, "removed.js"));
  await writeSource("notes.txt", ["latest notes"]);
  const head = commit("rename and edit source");
  await writeFile(
    join(packageDirectory, "check.mjs"),
    `
const scope = JSON.parse(process.env.OMP_VERIFIER_PR_SCOPE);
const paths = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
console.log(JSON.stringify({
  status: "PASS",
  summary: "Received selected hunks",
  evidence: JSON.stringify({ scope, paths }),
}));
`,
  );

  // Act
  const review = (reviewScope) =>
    runAutomaticVerificationForPaths({
      cwd: projectDirectory,
      packageDirectory: dirname(packageDirectory),
      baseRef: "upstream",
      reviewScope,
    });
  const [commitReview] = await review("commit");
  const [finalReview] = await review("final");

  // Assert
  for (const [result, mode, comparison] of [
    [commitReview, "commit", parent],
    [finalReview, "final", mergeBase],
  ]) {
    assert.equal(result.status, "PASS", result.evidence);
    assert.equal(result.scope.mode, "changed-lines");
    const { scope, paths } = JSON.parse(result.evidence);
    assert.equal(scope.version, 1);
    assert.deepEqual(scope.changedPaths, paths);
    assert.deepEqual(
      paths,
      result.matches.map((match) => match.path),
    );
    assert.ok(paths.includes("new.js"));
    assert.ok(paths.includes("old.js"));
    assert.ok(paths.includes("removed.js"));
    assert.ok(!paths.includes("notes.txt"));
    assert.equal(scope.reviewScope, mode);
    assert.equal(scope.baseRef, "upstream");
    assert.equal(scope.baseCommit, base);
    assert.equal(scope.mergeBaseCommit, mergeBase);
    assert.equal(scope.comparisonCommit, comparison);
    assert.equal(scope.headCommit, head);
    assert.deepEqual(scope.renames, [{ from: "old.js", to: "new.js" }]);
    assert.deepEqual(scope.deletedPaths, ["removed.js"]);
    assert.deepEqual(scope.wholeFilePaths, []);
    assert.equal(scope.lineRanges["notes.txt"], undefined);
    assert.equal(scope.removedLineRanges["notes.txt"], undefined);
    assert.deepEqual(scope.removedLineRanges["removed.js"], [[1, 2]]);
  }

  const commitScope = JSON.parse(commitReview.evidence).scope;
  assert.deepEqual(commitScope.lineRanges["new.js"], [[14, 14]]);
  assert.deepEqual(commitScope.removedLineRanges["new.js"], [[14, 14]]);
  assert.ok(!commitScope.changedPaths.includes("earlier.js"));
  const finalScope = JSON.parse(finalReview.evidence).scope;
  assert.deepEqual(finalScope.lineRanges["new.js"], [
    [2, 2],
    [14, 14],
  ]);
  assert.deepEqual(finalScope.removedLineRanges["new.js"], [
    [2, 2],
    [14, 14],
  ]);
  assert.deepEqual(finalScope.lineRanges["earlier.js"], [[1, 1]]);

  // If policy excludes the destination, the source alias cannot certify its edited hunks.
  await writeFile(
    join(projectDirectory, ".omp-verifier.json"),
    JSON.stringify({
      requirements: [{ id: "publisher:syntax", path: "old.js" }],
      suppressions: ["new.js", "removed.js"].map((path) => ({
        id: "publisher:syntax",
        path,
        reason: "Excluded by project policy",
      })),
    }),
  );
  const oldAliasReview = await review("commit");
  const blockedAlias = oldAliasReview.find((result) => result.status === "BLOCKED");
  assert.deepEqual(blockedAlias?.matches, [{ path: "old.js", trigger: "**/*.js" }]);
  assert.match(blockedAlias.evidence, /renamed source old\.js.*unselected destination new\.js/);
  assert.ok(!oldAliasReview.some((result) => result.status === "PASS"));
});

test("when optional matches are viewed, a routine provider only checks the remaining paths", async (t) => {
  // Arrange
  const { projectDirectory, packageDirectory, commit } = await baseScopeFixture(t, { executionScope: "changed-lines" });
  await writeFile(join(projectDirectory, "notes.txt"), "baseline\n");
  const baseRef = commit("baseline");
  await writeFile(join(projectDirectory, "first-viewed.js"), "const invalid = ;\n");
  await writeFile(join(projectDirectory, "second-viewed.js"), "const invalid = ;\n");
  await writeFile(join(projectDirectory, "unviewed.js"), "export const valid = true;\n");
  commit("add optional paths");
  const commitDelivery = await captureDeliveryScope({
    repositoryRoot: projectDirectory,
    baseRef,
    reviewScope: "commit",
  });
  const finalDelivery = await captureDeliveryScope({ repositoryRoot: projectDirectory, baseRef, reviewScope: "final" });
  const review = (delivery, viewedPaths) =>
    runAutomaticVerification({
      cwd: projectDirectory,
      packageDirectory: dirname(packageDirectory),
      changedPaths: delivery.changedPaths,
      delivery,
      viewedPaths,
    });
  const viewedPaths = new Set(["first-viewed.js", "second-viewed.js"]);

  // Act
  const partial = await review(commitDelivery, viewedPaths);
  const complete = await review(commitDelivery, new Set([...viewedPaths, "unviewed.js"]));
  const final = await review(finalDelivery, viewedPaths);

  // Assert
  assert.deepEqual(
    partial.map((result) => result.status),
    ["SUPPRESSED", "PASS"],
  );
  assert.deepEqual(
    partial[0].matches.map((match) => match.path),
    ["first-viewed.js", "second-viewed.js"],
  );
  assert.deepEqual(
    partial[1].matches.map((match) => match.path),
    ["unviewed.js"],
  );
  assert.deepEqual(
    complete.map((result) => result.status),
    ["SUPPRESSED"],
  );
  assert.deepEqual(
    complete[0].matches.map((match) => match.path),
    ["first-viewed.js", "second-viewed.js", "unviewed.js"],
  );
  assert.deepEqual(
    final.map((result) => result.status),
    ["FAIL"],
  );
  assert.match(final[0].evidence, /first-viewed\.js/);
  assert.match(final[0].evidence, /second-viewed\.js/);
});

test("when a viewed file requires verification, runnable requirements and missing providers still report their outcome", async (t) => {
  // Arrange
  const { projectDirectory, packageDirectory, commit } = await baseScopeFixture(t, { executionScope: "changed-lines" });
  await writeFile(
    join(projectDirectory, ".omp-verifier.json"),
    JSON.stringify({
      requirements: [
        { id: "publisher:syntax", path: "required.js" },
        { id: "publisher:missing", path: "required.js" },
      ],
    }),
  );
  const baseRef = commit("baseline policy");
  await writeFile(join(projectDirectory, "optional.js"), "const invalid = ;\n");
  await writeFile(join(projectDirectory, "required.js"), "const invalid = ;\n");
  commit("add optional and required paths");
  const delivery = await captureDeliveryScope({ repositoryRoot: projectDirectory, baseRef, reviewScope: "commit" });

  // Act
  const results = await runAutomaticVerification({
    cwd: projectDirectory,
    packageDirectory: dirname(packageDirectory),
    changedPaths: delivery.changedPaths,
    delivery,
    viewedPaths: new Set(["optional.js", "required.js"]),
  });

  // Assert
  assert.deepEqual(
    results.map(({ id, status, matches }) => ({ id, status, paths: matches.map((match) => match.path) })),
    [
      { id: "publisher:missing", status: "BLOCKED", paths: ["required.js"] },
      { id: "publisher:syntax", status: "SUPPRESSED", paths: ["optional.js"] },
      { id: "publisher:syntax", status: "FAIL", paths: ["required.js"] },
    ],
  );
  assert.match(results[2].evidence, /required\.js/);
  assert.doesNotMatch(results[2].evidence, /optional\.js/);
});

test("when an executable provider applies the PR scope, only an explicit cleanup selection admits a legacy violation", async (t) => {
  // Arrange
  const { projectDirectory, packageDirectory, commit, run } = await baseScopeFixture(t);
  const source = join(projectDirectory, "policy.js");
  await writeFile(source, "// violation: legacy\n// allowed\n");
  const base = commit("existing policy");
  await writeFile(source, "// violation: legacy\n// violation: introduced\n");
  commit("change second policy line");
  await writeFile(
    join(packageDirectory, "check.mjs"),
    `
import { readFile } from "node:fs/promises";
const scope = JSON.parse(process.env.OMP_VERIFIER_PR_SCOPE);
const problems = [];
for (const path of JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS)) {
  const lines = (await readFile(path, "utf8")).split("\\n");
  for (const [index, text] of lines.entries()) {
    const line = index + 1;
    const eligible = scope.wholeFilePaths.includes(path)
      || scope.lineRanges[path].some(([first, last]) => first <= line && line <= last);
    if (eligible && text.startsWith("// violation:")) {
      problems.push(text);
    }
  }
}
console.log(JSON.stringify({
  status: problems.length ? "FAIL" : "PASS",
  summary: "Policy findings",
  evidence: problems.join("\\n"),
}));
`,
  );

  // Act
  const changedLines = run("automatic", "--base", base, "policy.js");
  const cleanup = run("automatic", "--base", base, "--whole-file", "policy.js");

  // Assert
  assert.equal(JSON.parse(changedLines.stdout)[0].evidence, "// violation: introduced");
  assert.equal(JSON.parse(cleanup.stdout)[0].evidence, "// violation: legacy\n// violation: introduced");
});

test("when a stacked PR names its parent as base, parent-only violations are not attributed to the child", async (t) => {
  // Arrange
  const { projectDirectory, commit, run } = await baseScopeFixture(t);
  await writeFile(join(projectDirectory, "baseline.js"), "export const baseline = true;\n");
  const trunk = commit("trunk");
  await writeFile(join(projectDirectory, "parent.js"), "const invalid = ;\n");
  const parent = commit("parent change");
  await writeFile(join(projectDirectory, "child.js"), "export const child = true;\n");
  commit("child change");

  // Act
  const child = run("automatic", "--base", parent, "child.js");
  const entireStack = run("automatic", "--base", trunk, "child.js");

  // Assert
  assert.equal(child.status, 0);
  assert.equal(JSON.parse(child.stdout)[0].status, "PASS");
  assert.deepEqual(JSON.parse(child.stdout)[0].matches, [{ path: "child.js", trigger: "**/*.js" }]);
  assert.equal(entireStack.status, 1);
  assert.match(JSON.parse(entireStack.stdout)[0].evidence, /parent\.js/);
});

test("when PR source is renamed, selection retains the old deletion and checks the new source", async (t) => {
  // Arrange
  const { projectDirectory, commit, run } = await baseScopeFixture(t);
  await writeFile(join(projectDirectory, "old.js"), "export const old = true;\n");
  const base = commit("old source");
  await rename(join(projectDirectory, "old.js"), join(projectDirectory, "new.js"));
  await writeFile(join(projectDirectory, "new.js"), "const invalid = ;\n");
  commit("renamed invalid source");

  // Act
  const result = run("automatic", "--base", base, "new.js");

  // Assert
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stdout)[0].evidence, /new\.js/);
  assert.deepEqual(JSON.parse(result.stdout)[0].matches, [
    { path: "new.js", trigger: "**/*.js" },
    { path: "old.js", trigger: "**/*.js" },
  ]);
});

test("when a PR deletes its only applicable source or has no diff, verification does not lint unrelated sources", async (t) => {
  // Arrange
  const { projectDirectory, commit, run } = await baseScopeFixture(t);
  await writeFile(join(projectDirectory, "removed.js"), "export const removed = true;\n");
  await writeFile(join(projectDirectory, "baseline.js"), "const invalid = ;\n");
  const base = commit("baseline");
  await rm(join(projectDirectory, "removed.js"));
  commit("delete source");

  // Act
  const deleted = run("automatic", "--base", base, "removed.js");
  const empty = run("automatic", "--base", "HEAD", "baseline.js");

  // Assert
  assert.equal(deleted.status, 0);
  assert.deepEqual(JSON.parse(deleted.stdout), []);
  assert.equal(empty.status, 0);
  assert.deepEqual(JSON.parse(empty.stdout), []);
});

test("when the requested base is unavailable or has unrelated ancestry, verification remains BLOCKED", async (t) => {
  // Arrange
  const { projectDirectory, git, commit, run } = await baseScopeFixture(t);
  await writeFile(join(projectDirectory, "baseline.js"), "export const baseline = true;\n");
  const base = commit("baseline");
  git("checkout", "--quiet", "--orphan", "unrelated");
  git("rm", "-rf", "--quiet", ".");
  await writeFile(join(projectDirectory, "other.js"), "export const other = true;\n");
  commit("unrelated root");

  // Act
  const missing = run("automatic", "--base", "missing-ref");
  const unrelated = run("automatic", "--base", base);

  // Assert
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout)[0].status, "BLOCKED");
  assert.equal(unrelated.status, 1);
  assert.equal(JSON.parse(unrelated.stdout)[0].status, "BLOCKED");
});

test("when base selection is combined with another scope or command, the CLI rejects the ambiguous invocation", async (t) => {
  // Arrange
  const { projectDirectory, commit, run } = await baseScopeFixture(t);
  await writeFile(join(projectDirectory, "baseline.js"), "export const baseline = true;\n");
  commit("baseline");

  // Act
  const worktree = run("automatic", "--base", "HEAD", "--worktree");
  const manual = run("run", "--base", "HEAD");

  // Assert
  assert.equal(worktree.status, 2);
  assert.equal(manual.status, 2);
});
