import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { withVerificationRestart } from "#root/omp-plugin/verification-restart.js";
import { bindLint, projectFixture, writeProjectFile } from "#root/test/project-lint-fixture.js";
import {
  runAutomaticEditChecks,
  runAutomaticVerification,
  runAutomaticVerificationForPaths,
  runCurrentAutomaticVerification,
  runInstalledVerificationChecks,
  runVerificationCheck,
} from "#root/omp-plugin/verifications.js";

import { captureVerificationFreshness, revalidateVerificationResult } from "#root/omp-plugin/verification-freshness.js";

const SOURCE = "source.js";
const FAST_CHECK = "publisher:fast";
const SLOW_CHECK = "publisher:slow";
const INITIAL_SOURCE = "initial broken source\n";
const DIAGNOSTIC = "source.js:1:8: fix the broken value";
const PROJECT_LINT = "verifier:project-lint";
const GO_FILE = "module/selected.go";
const GO_SIBLING = "module/sibling.go";
const GO_DIAGNOSTIC = "sibling.go:2:3: unused function";

async function fixture(
  t,
  { holdFast = false, slowSibling = false, holdPass = false, executionScope = "changed-files" } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "verifier-source-freshness-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cwd = join(directory, "checkout");
  const packageDirectory = join(directory, "plugins", "node_modules");
  const provider = join(packageDirectory, "publisher");
  const markers = join(directory, "markers");
  await Promise.all([mkdir(cwd), mkdir(markers), mkdir(provider, { recursive: true })]);
  await writeFile(
    join(packageDirectory, "..", "package.json"),
    JSON.stringify({ dependencies: { publisher: "1.0.0" } }),
  );
  const checks = [{ id: FAST_CHECK, entry: "./fast.mjs" }];
  if (slowSibling) checks.push({ id: SLOW_CHECK, entry: "./slow.mjs" });

  await writeFile(
    join(provider, "package.json"),
    JSON.stringify({
      name: "publisher",
      omp: {
        extensions: ["./index.js"],
        verifications: checks.map((check) => ({
          label: check.id,
          description: "Inspect the scoped source before returning the offline verdict",
          pathTriggers: [SOURCE],
          executionScope,
          timeoutMs: 4_000,
          ...check,
        })),
      },
    }),
  );
  const gate = `
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
const markers = ${JSON.stringify(markers)};
async function record(name, contents) {
  await writeFile(join(markers, name), contents);
}
async function waitForRelease(name) {
  for (;;) {
    try { await access(join(markers, name)); return; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await setTimeout(10);
  }
}
`;
  await writeFile(
    join(provider, "fast.mjs"),
    `${gate}
const source = await readFile(${JSON.stringify(SOURCE)}, "utf8").catch(error => {
  if (error.code === "ENOENT") return "";
  throw error;
});
const failed = source.includes("broken");
await record(failed ? "fast-fail-read" : "fast-pass-read", source);
if (failed && ${holdFast}) await waitForRelease("release-fast-fail");
if (!failed && ${holdPass}) await waitForRelease("release-fast-pass");
console.log(JSON.stringify(failed ? {
  status: "FAIL", summary: "Broken source value", evidence: ${JSON.stringify(DIAGNOSTIC)}, nextCheck: "Replace the broken value",
  freshness: { repositoryRoot: "/not-the-checkout", paths: ["forged"] },
} : { status: "PASS", summary: "No broken value" }));
`,
  );
  if (slowSibling) {
    await writeFile(
      join(provider, "slow.mjs"),
      `${gate}
await record("slow-started", "");
await waitForRelease("release-slow");
console.log(JSON.stringify({ status: "PASS", summary: "Slow sibling finished" }));
`,
    );
  }

  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Freshness fixture");
  git("commit", "--allow-empty", "--quiet", "-m", "Base");
  git("branch", "target");
  const sourcePath = join(cwd, SOURCE);
  await writeFile(sourcePath, INITIAL_SOURCE);
  return { cwd, packageDirectory, sourcePath, directory, markers, git };
}

async function waitForMarker(markers, name) {
  const marker = join(markers, name);
  for (let retry = 0; retry < 100; retry++) {
    try {
      await access(marker);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await setTimeout(15);
  }
  assert.fail(`Offline check did not reach ${name}`);
}

async function goFixture(t) {
  const cwd = await projectFixture(t);
  const markers = await mkdtemp(join(tmpdir(), "verifier-go-freshness-"));
  t.after(() => rm(markers, { recursive: true, force: true }));

  await Promise.all([
    writeProjectFile(cwd, GO_FILE, "package sample\n"),
    writeProjectFile(cwd, GO_SIBLING, "package sample\nfunc unused() {}\n"),
    writeProjectFile(cwd, "module/go.mod", "module example.invalid/sample\n\ngo 1.26\n"),
  ]);
  const moduleRoot = join(cwd, "module");
  return { cwd, markers, moduleRoot };
}

async function writeGoWrapper(moduleRoot, script) {
  await writeProjectFile(moduleRoot, "tools/check-go", `#!/bin/sh\n${script}\n`);
  await chmod(join(moduleRoot, "tools/check-go"), 0o755);
}

function setEnvironment(t, name, value) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = previous;
    }
  });
}

async function installedVerifier(t, markers) {
  const packageDirectory = join(markers, "node_modules");
  await mkdir(packageDirectory);
  await symlink(fileURLToPath(new URL("../", import.meta.url)), join(packageDirectory, "omp-verifier"));
  await writeFile(
    join(markers, "package.json"),
    JSON.stringify({ name: "omp-plugins", dependencies: { "omp-verifier": "fixture" } }),
  );
  setEnvironment(t, "OMP_VERIFIER_PACKAGE_DIRECTORY", packageDirectory);
  return packageDirectory;
}

function assertSuperseded(result, id = FAST_CHECK) {
  assert.equal(result.id, id);
  assert.equal(result.status, "SUPERSEDED");
  assert.equal(result.stale, true);
  assert.doesNotMatch(JSON.stringify(result), /fix the broken value|Replace the broken value|No broken value/);
}

test("when selecting a nested Go file, lint reports the sibling violation from that module's wrapper", async (t) => {
  // Arrange
  const { cwd, markers, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["./tools/check-go"], { scope: "module" });
  await writeGoWrapper(
    moduleRoot,
    `test "$#" -eq 0 && test -f sibling.go || exit 2
echo '${GO_DIAGNOSTIC}'
awk 'BEGIN { for (i = 0; i < 12000; i++) print "noise" }'
exit 1`,
  );
  const packageDirectory = await installedVerifier(t, markers);
  await writeFile(join(cwd, "go.mod"), "module example.invalid/parent\n");
  await mkdir(join(cwd, "module", "dev"));

  // Act
  const [result] = await runInstalledVerificationChecks({
    cwd,
    packageDirectory,
    target: GO_FILE,
    rule: PROJECT_LINT,
    tier: "quality",
  });

  // Assert
  assert.equal(result.status, "FAIL", JSON.stringify(result));
  assert.match(result.evidence, /whole module/);
  assert.ok(result.evidence.includes(GO_DIAGNOSTIC));
  assert.deepEqual(result.scope.changedPaths, [GO_FILE]);
});

test("when resuming a check, Go module lint reruns a prior PASS", async (t) => {
  // Arrange
  const { cwd, markers, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["./tools/check-go"], { scope: "module" });
  await writeGoWrapper(
    moduleRoot,
    `test "$#" -eq 0 && test -f sibling.go || exit 2
echo '${GO_DIAGNOSTIC}' > '${join(markers, "go-read")}'`,
  );
  const packageDirectory = await installedVerifier(t, markers);
  setEnvironment(t, "PI_CODING_AGENT_DIR", join(markers, "agent"));
  const run = () =>
    runInstalledVerificationChecks({
      cwd,
      packageDirectory,
      target: GO_FILE,
      rule: PROJECT_LINT,
      tier: "quality",
    });

  await withVerificationRestart({ cwd, packageDirectory, command: "run", scope: { target: GO_FILE } }, async () => {
    const marker = join(markers, "go-read");

    // Act
    const [first] = await run();
    await rm(marker);
    const [repeated] = await run();

    // Assert
    assert.equal(first.status, "PASS", JSON.stringify(first));
    assert.equal(repeated.status, "PASS");
    assert.equal((await readFile(marker, "utf8")).trim(), GO_DIAGNOSTIC);
  });
});

test("when an ignored Go sibling changes during lint, automatic feedback discards the old finding", async (t) => {
  // Arrange
  const { cwd, markers, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["./tools/check-go"], { scope: "module" });
  await writeGoWrapper(
    moduleRoot,
    `test "$#" -eq 0 && test -f sibling.go || exit 2
echo '${GO_DIAGNOSTIC}' > '${join(markers, "go-read")}'
attempts=0
while [ ! -f '${join(markers, "release-go")}' ]; do
  attempts=$((attempts + 1))
  [ "$attempts" -lt 200 ] || exit 2
  sleep 0.01
done
cat '${join(markers, "go-read")}'
exit 1`,
  );
  await writeFile(join(cwd, ".gitignore"), `${GO_SIBLING}\n`);
  const pending = runAutomaticEditChecks(cwd, [GO_FILE], {
    packageDirectory: join(markers, "missing-packages"),
    tier: "budget",
  });
  await waitForMarker(markers, "go-read");

  // Act
  await writeFile(join(cwd, GO_SIBLING), "package sample\n");
  await writeFile(join(markers, "release-go"), "");
  const {
    results: [late],
  } = await pending;

  // Assert
  assertSuperseded(late, PROJECT_LINT);
  assert.equal(late.evidence, undefined);
  assert.equal(JSON.stringify(late).includes(GO_DIAGNOSTIC), false);
});

async function savedModuleFinding(cwd) {
  const scope = { repositoryRoot: cwd, changedPaths: [GO_FILE] };
  const freshness = await captureVerificationFreshness(scope, { goModules: ["module"] });
  const result = { id: PROJECT_LINT, status: "FAIL", evidence: GO_DIAGNOSTIC, scope, freshness };
  return JSON.parse(JSON.stringify(result));
}

test("when the Go module is unchanged, the saved sibling finding remains available", async (t) => {
  // Arrange
  const { cwd, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["golangci-lint", "run", "--fix=false", "./..."], { scope: "module" });
  const saved = await savedModuleFinding(cwd);

  // Act
  const result = await revalidateVerificationResult(saved);

  // Assert
  assert.equal(result.status, "FAIL");
  assert.equal(result.evidence, GO_DIAGNOSTIC);
});

test("when a Go file is added, the saved module finding expires", async (t) => {
  // Arrange
  const { cwd, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["golangci-lint", "run", "--fix=false", "./..."], { scope: "module" });
  const saved = await savedModuleFinding(cwd);

  // Act
  await writeFile(join(moduleRoot, "new.go"), "package sample\n");

  // Assert
  const result = await revalidateVerificationResult(saved);
  assertSuperseded(result, PROJECT_LINT);
  assert.equal(result.evidence, undefined);
  assert.equal(JSON.stringify(result).includes(GO_DIAGNOSTIC), false);
});

test("when a Go sibling is deleted, the saved module finding expires", async (t) => {
  // Arrange
  const { cwd, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["golangci-lint", "run", "--fix=false", "./..."], { scope: "module" });
  const saved = await savedModuleFinding(cwd);

  // Act
  await rm(join(cwd, GO_SIBLING));

  // Assert
  const result = await revalidateVerificationResult(saved);
  assertSuperseded(result, PROJECT_LINT);
  assert.equal(result.evidence, undefined);
  assert.equal(JSON.stringify(result).includes(GO_DIAGNOSTIC), false);
});

test("when a parent linter config appears, the saved module finding expires", async (t) => {
  // Arrange
  const { cwd, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["golangci-lint", "run", "--fix=false", "./..."], { scope: "module" });
  const saved = await savedModuleFinding(cwd);

  // Act
  await writeFile(join(cwd, ".golangci.yml"), 'version: "2"\n');

  // Assert
  const result = await revalidateVerificationResult(saved);
  assertSuperseded(result, PROJECT_LINT);
  assert.equal(result.evidence, undefined);
  assert.equal(JSON.stringify(result).includes(GO_DIAGNOSTIC), false);
});

test("when the workspace checksum appears, the saved module finding expires", async (t) => {
  // Arrange
  const { cwd, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["golangci-lint", "run", "--fix=false", "./..."], { scope: "module" });
  const saved = await savedModuleFinding(cwd);

  // Act
  await writeFile(join(cwd, "go.work.sum"), "changed\n");

  // Assert
  const result = await revalidateVerificationResult(saved);
  assertSuperseded(result, PROJECT_LINT);
  assert.equal(result.evidence, undefined);
  assert.equal(JSON.stringify(result).includes(GO_DIAGNOSTIC), false);
});

test("when the bound wrapper changes, the saved module finding expires", async (t) => {
  // Arrange
  const { cwd, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["./tools/check-go"], { scope: "module" });
  await writeGoWrapper(moduleRoot, `echo '${GO_DIAGNOSTIC}'\nexit 1`);
  const saved = await savedModuleFinding(cwd);

  // Act
  await writeGoWrapper(moduleRoot, "exit 0");

  // Assert
  const result = await revalidateVerificationResult(saved);
  assertSuperseded(result, PROJECT_LINT);
  assert.equal(result.evidence, undefined);
  assert.equal(JSON.stringify(result).includes(GO_DIAGNOSTIC), false);
});

test("when only a wrapper's policy file changes, the saved module finding expires", async (t) => {
  // Arrange
  const { cwd, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["./tools/check-go"], { scope: "module" });
  await writeGoWrapper(moduleRoot, "exec golangci-lint run --config policy/lint.yml --fix=false ./...");
  await writeProjectFile(moduleRoot, "policy/lint.yml", 'version: "2"\n');
  const saved = await savedModuleFinding(cwd);

  // Act
  await writeFile(join(moduleRoot, "policy/lint.yml"), 'version: "2"\nlinters:\n  disable: [unused]\n');

  // Assert
  const result = await revalidateVerificationResult(saved);
  assertSuperseded(result, PROJECT_LINT);
  assert.equal(result.evidence, undefined);
  assert.equal(JSON.stringify(result).includes(GO_DIAGNOSTIC), false);
});

test("when module authorization is withdrawn, the saved module finding expires", async (t) => {
  // Arrange
  const { cwd, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["./tools/check-go"], { scope: "module" });
  await writeGoWrapper(moduleRoot, `echo '${GO_DIAGNOSTIC}'\nexit 1`);
  const saved = await savedModuleFinding(cwd);

  // Act
  await bindLint(moduleRoot, "go", ["./tools/check-go"]);

  // Assert
  const result = await revalidateVerificationResult(saved);
  assertSuperseded(result, PROJECT_LINT);
  assert.equal(result.evidence, undefined);
  assert.equal(JSON.stringify(result).includes(GO_DIAGNOSTIC), false);
});

test("when a Go sibling exceeds the capture limit, automatic lint blocks before invoking the wrapper", async (t) => {
  // Arrange
  const { cwd, markers, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["./tools/check-go"], { scope: "module" });
  await writeGoWrapper(moduleRoot, `touch '${join(markers, "go-read")}'`);
  await truncate(join(cwd, GO_SIBLING), 64 * 1024 * 1024 + 1);

  // Act
  const {
    results: [result],
  } = await runAutomaticEditChecks(cwd, [GO_FILE], {
    packageDirectory: join(markers, "missing-packages"),
    tier: "budget",
  });

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /requires a bounded regular source file: module\/sibling\.go/);
  await assert.rejects(access(join(markers, "go-read")), { code: "ENOENT" });
});

test("when checking a pinned commit, lint ignores an inherited Go module opt-in", async (t) => {
  // Arrange
  const { cwd, markers, moduleRoot } = await goFixture(t);
  await bindLint(moduleRoot, "go", ["./tools/check-go"], { scope: "module" });
  await writeGoWrapper(moduleRoot, `touch '${join(markers, "go-read")}'`);
  const packageDirectory = await installedVerifier(t, markers);
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("add", "module");
  git("commit", "--quiet", "-m", "Go module");
  const commit = git("rev-parse", "HEAD");
  setEnvironment(t, "OMP_VERIFIER_LINT_GO_MODULES", '["module"]');

  // Act
  const [result] = await runInstalledVerificationChecks({
    cwd,
    packageDirectory,
    target: { commit },
    rule: PROJECT_LINT,
    tier: "quality",
  });

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /cannot be confined to changed files/);
  await assert.rejects(access(join(markers, "go-read")), { code: "ENOENT" });
});

test("when a different provider claims the lint ID, it cannot inherit the Go module opt-in", async (t) => {
  // Arrange
  const cwd = await projectFixture(t);
  const script = join(cwd, "other.mjs");
  await writeFile(
    script,
    `
    const modules = process.env.OMP_VERIFIER_LINT_GO_MODULES;
    console.log(JSON.stringify(modules
      ? { status: "FAIL", summary: "Unexpected module scope" }
      : { status: "PASS", summary: "No module scope inherited" }));
  `,
  );
  setEnvironment(t, "OMP_VERIFIER_LINT_GO_MODULES", '["module"]');

  // Act
  const result = await runVerificationCheck({ id: PROJECT_LINT, entryPath: script, timeoutMs: 2_000 }, cwd, [GO_FILE]);

  // Assert
  assert.equal(result.status, "PASS");
});

test("when three edits and a current PASS overtake an old FAIL, the old invocation cannot publish advice", async (t) => {
  // Arrange
  const { cwd, packageDirectory, sourcePath, markers } = await fixture(t, { holdFast: true });
  const published = [];
  const older = runCurrentAutomaticVerification({
    cwd,
    packageDirectory,
    publishResult: async (result) => published.push(result),
  });
  await waitForMarker(markers, "fast-fail-read");
  assert.equal(await readFile(join(markers, "fast-fail-read"), "utf8"), INITIAL_SOURCE);

  // Act
  await writeFile(sourcePath, "second broken source\n");
  await writeFile(sourcePath, "third broken source\n");
  await writeFile(sourcePath, "current repaired source\n");
  const [current] = await runAutomaticVerificationForPaths({ cwd, packageDirectory, changedPaths: [SOURCE] });
  await writeFile(join(markers, "release-fast-fail"), "");
  const [late] = await older;

  // Assert
  assert.equal(current.status, "PASS");
  assertSuperseded(late);
  assert.deepEqual(published, []);
});

test("when a fast finding is published before a sibling starts, a later selected edit removes it from aggregate output", async (t) => {
  // Arrange
  const { cwd, packageDirectory, sourcePath, markers } = await fixture(t, { slowSibling: true });
  let published;

  // Act
  const aggregate = runAutomaticVerificationForPaths({
    cwd,
    packageDirectory,
    changedPaths: [SOURCE],
    publishResult: async (result) => {
      await assert.rejects(access(join(markers, "slow-started")), { code: "ENOENT" });
      published = result;
    },
  });
  await waitForMarker(markers, "slow-started");
  assert.equal(published?.evidence, DIAGNOSTIC);
  assert.equal(published.nextCheck, "Replace the broken value");
  assert.equal(published.scope.repositoryRoot, cwd);

  await writeFile(join(cwd, "unrelated.js"), "Unselected changes leave the same finding current.\n");
  assert.equal(await revalidateVerificationResult(published), published);
  await writeFile(sourcePath, "Repaired selected source\n");
  await writeFile(join(markers, "release-slow"), "");
  const [fast, slow] = await aggregate;

  // Assert
  assertSuperseded(fast);
  assertSuperseded(slow, SLOW_CHECK);
});

test("when selected source changes after settlement, the CLI writer does not print the previous finding", async (t) => {
  // Arrange
  const { cwd, packageDirectory, sourcePath } = await fixture(t);
  const settled = await runAutomaticVerificationForPaths({ cwd, packageDirectory, changedPaths: [SOURCE] });
  assert.equal(settled[0]?.evidence, DIAGNOSTIC);
  await writeFile(sourcePath, "new selected content\n");

  // Act
  const outputModule = new URL("../bin/cli-output.js", import.meta.url);
  const output = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { readFileSync } from "node:fs";
    import { writeResults } from ${JSON.stringify(outputModule.href)};
    await writeResults(JSON.parse(readFileSync(0, "utf8")), { reporter: "json", failuresOnly: true });
  `,
    ],
    { cwd, input: JSON.stringify(settled), encoding: "utf8" },
  );

  // Assert
  assert.equal(output.status, 1, output.stderr);
  const [reported] = JSON.parse(output.stdout);
  assertSuperseded(reported);
});

test("when an old provider reads valid source, its late PASS cannot approve newly broken source", async (t) => {
  // Arrange
  const { cwd, packageDirectory, sourcePath, markers } = await fixture(t, { holdPass: true });
  await writeFile(sourcePath, "valid source\n");
  const pending = runAutomaticVerificationForPaths({ cwd, packageDirectory, changedPaths: [SOURCE] });
  await waitForMarker(markers, "fast-pass-read");

  // Act
  await writeFile(sourcePath, "now broken\n");
  const [current] = await runAutomaticVerificationForPaths({ cwd, packageDirectory, changedPaths: [SOURCE] });
  await writeFile(join(markers, "release-fast-pass"), "");
  const [late] = await pending;

  // Assert
  assert.equal(current.status, "FAIL");
  assert.equal(current.evidence, DIAGNOSTIC);
  assertSuperseded(late);
});

test("when a dirty overlay changes without moving its hunk, older delivery selection cannot certify it", async (t) => {
  // Arrange
  const { cwd, packageDirectory, sourcePath, markers } = await fixture(t);
  const delivery = await captureDeliveryScope({ repositoryRoot: cwd, baseRef: "target", candidatePaths: [SOURCE] });
  await writeFile(sourcePath, "edited broken overlay\n");

  // Act
  const [obsolete] = await runAutomaticVerification({
    cwd,
    packageDirectory,
    changedPaths: delivery.changedPaths,
    delivery,
  });
  const [fresh] = await runAutomaticVerificationForPaths({
    cwd,
    packageDirectory,
    baseRef: "target",
    changedPaths: [SOURCE],
  });

  // Assert
  assertSuperseded(obsolete);
  assert.equal(fresh.evidence, DIAGNOSTIC);
  assert.equal(await readFile(join(markers, "fast-fail-read"), "utf8"), "edited broken overlay\n");
});

for (const reviewScope of ["commit", "final"]) {
  test(`when the selected index changes or the base moves, a captured ${reviewScope} finding stops being current`, async (t) => {
    // Arrange
    const { cwd, packageDirectory, sourcePath, git } = await fixture(t, { executionScope: "changed-lines" });
    git("add", SOURCE);
    git("commit", "--quiet", "-m", "First source edit");
    const earlierBlob = git("rev-parse", `HEAD:${SOURCE}`);
    await writeFile(sourcePath, "latest committed broken source\n");
    git("add", SOURCE);
    git("commit", "--quiet", "-m", "Later source edit");
    const [finding] = await runAutomaticVerificationForPaths({ cwd, packageDirectory, baseRef: "target", reviewScope });
    assert.equal(finding.evidence, DIAGNOSTIC);

    // Act
    git("update-index", "--cacheinfo", `100644,${earlierBlob},${SOURCE}`);
    const afterIndexChange = await revalidateVerificationResult(finding);
    git("reset", "--quiet", "HEAD", "--", SOURCE);
    git("branch", "-f", "target", "HEAD");
    const afterBaseChange = await revalidateVerificationResult(finding);

    // Assert
    assertSuperseded(afterIndexChange);
    assertSuperseded(afterBaseChange);
  });
}

test("when a path absent after a staged rename is recreated, the destination finding is no longer current", async (t) => {
  // Arrange
  const { cwd, packageDirectory, sourcePath, git } = await fixture(t);
  const original = join(cwd, "old.js");
  await rename(sourcePath, original);
  git("add", "old.js");
  git("commit", "--quiet", "-m", "Track the old path");
  git("mv", "old.js", SOURCE);
  const [result] = await runCurrentAutomaticVerification({ cwd, packageDirectory });
  assert.equal(result.status, "FAIL");

  // Act
  await writeFile(original, "source returned at its original location\n");

  // Assert
  assertSuperseded(await revalidateVerificationResult(result));
});

test("when selected source becomes a link outside the checkout, it cannot run or publish", async (t) => {
  // Arrange
  const { cwd, packageDirectory, sourcePath, directory, markers } = await fixture(t);
  const outside = join(directory, "outside.js");
  await writeFile(outside, INITIAL_SOURCE);
  await rm(sourcePath);
  await symlink(outside, sourcePath);

  // Act
  const [result] = await runAutomaticVerificationForPaths({ cwd, packageDirectory, changedPaths: [SOURCE] });

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /requires a bounded regular source file/);
  await assert.rejects(access(join(markers, "fast-fail-read")), { code: "ENOENT" });
});

test("when selected inputs change inside an active restart attempt, a saved PASS is not used for the new source", async (t) => {
  // Arrange
  const { cwd, packageDirectory, sourcePath, directory, markers } = await fixture(t);
  const originalAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(directory, "agent");
  t.after(() => {
    if (originalAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgent;
  });
  await writeFile(sourcePath, "valid source\n");
  const run = () => runAutomaticVerificationForPaths({ cwd, packageDirectory, changedPaths: [SOURCE] });

  // Act
  await withVerificationRestart(
    { cwd, packageDirectory, command: "automatic", scope: { changedPaths: [SOURCE] } },
    async () => {
      const [first] = await run();
      assert.equal(first.status, "PASS");
      const passMarker = join(markers, "fast-pass-read");
      await rm(passMarker);
      const [restored] = await run();
      assert.equal(restored.status, "PASS");
      await assert.rejects(access(passMarker), { code: "ENOENT" });

      await writeFile(sourcePath, "broken source\n");
      const [current] = await run();

      // Assert
      assert.equal(current.status, "FAIL");
      assert.equal(current.evidence, DIAGNOSTIC);
    },
  );
});
