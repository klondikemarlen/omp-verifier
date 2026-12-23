import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runAutomaticVerification, runInstalledVerificationChecks } from "#root/omp-plugin/verifications.js";
import {
  installProjectEslint,
  projectFixture,
  projectLintAdapter,
  writeProjectFile,
} from "#root/test/project-lint-fixture.js";

async function verificationPackage(t, source) {
  const packageDirectory = await mkdtemp(join(tmpdir(), "omp-verifier-project-lint-checks-"));
  t.after(() => rm(packageDirectory, { recursive: true, force: true }));
  const packagePath = join(packageDirectory, "fixture-lint-consumer");
  await mkdir(packagePath);
  await writeFile(
    join(packagePath, "package.json"),
    JSON.stringify({
      name: "fixture-lint-consumer",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: "fixture-lint-consumer:check",
            label: "Project lint integration",
            description: "Run project lint through the verifier coordinator",
            entry: "./check.mjs",
            cost: "low",
            pathTriggers: ["**/*.js"],
          },
        ],
      },
    }),
  );
  await writeFile(join(packagePath, "check.mjs"), source);
  return packageDirectory;
}

function projectLintCheckSource() {
  return `await import(${JSON.stringify(projectLintAdapter)});\n`;
}

async function lintProject(t, { ignores = [] } = {}) {
  const root = await projectFixture(t);
  const packageDirectory = await verificationPackage(t, projectLintCheckSource());
  await writeProjectFile(root, "package.json", JSON.stringify({ name: "lint-consumer-fixture", type: "module" }));
  await writeProjectFile(
    root,
    "eslint.config.mjs",
    `export default [
  { ignores: ${JSON.stringify(ignores)} },
  { files: ["**/*.js"], rules: { "no-unused-vars": "error" } },
];
`,
  );
  execFileSync("git", ["-C", root, "add", "package.json", "eslint.config.mjs"]);
  execFileSync("git", ["-C", root, "commit", "--quiet", "-m", "add lint configuration"]);

  await installProjectEslint(root);
  return { root, packageDirectory };
}

test("when a selected file passes ESLint, automatic and manual verification report the applicable check", async (t) => {
  // Arrange
  const { root, packageDirectory } = await lintProject(t);
  await writeProjectFile(root, "src/clean.js", "export const enabled = true;\n");

  // Act
  const automatic = await runAutomaticVerification({
    cwd: root,
    repositoryRoot: root,
    changedPaths: ["src/clean.js"],
    packageDirectory,
  });
  const manual = await runInstalledVerificationChecks({
    cwd: root,
    packageDirectory,
    target: "src/clean.js",
  });

  // Assert
  const expected = [["fixture-lint-consumer:check", "PASS"]];
  assert.deepEqual(
    automatic.map(({ id, status }) => [id, status]),
    expected,
  );
  assert.deepEqual(
    manual.map(({ id, status }) => [id, status]),
    expected,
  );
});

test("when lint ignores the selected source, automatic omits the result and manual reports no applicable checks", async (t) => {
  // Arrange
  const { root, packageDirectory } = await lintProject(t, { ignores: ["src/ignored.js"] });
  await writeProjectFile(root, "src/ignored.js", "const unused = true;\n");

  // Act
  const automatic = await runAutomaticVerification({
    cwd: root,
    repositoryRoot: root,
    changedPaths: ["src/ignored.js"],
    packageDirectory,
  });
  const manual = await runInstalledVerificationChecks({
    cwd: root,
    packageDirectory,
    target: "src/ignored.js",
  });

  // Assert
  assert.deepEqual(automatic, []);
  assert.deepEqual(
    manual.map(({ id, status, summary }) => [id, status, summary]),
    [["verifier:target", "N/A", "No checks applied to the selected files"]],
  );
});

test("when a lint check returns N/A but exits unsuccessfully, consumers preserve the execution failure", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const packageDirectory = await verificationPackage(
    t,
    `process.stdout.write(JSON.stringify({ status: "N/A", summary: "No lint work applies" }));\nprocess.exitCode = 1;\n`,
  );
  await writeProjectFile(root, "src/policy.js", "export const policy = true;\n");

  // Act
  const automatic = await runAutomaticVerification({
    cwd: root,
    repositoryRoot: root,
    changedPaths: ["src/policy.js"],
    packageDirectory,
  });
  const manual = await runInstalledVerificationChecks({
    cwd: root,
    packageDirectory,
    target: "src/policy.js",
  });

  // Assert
  assert.equal(automatic.length, 1);
  assert.equal(automatic[0].status, "BLOCKED");
  assert.match(automatic[0].summary, /exited with code 1/i);
  assert.equal(manual.length, 1);
  assert.equal(manual[0].status, "BLOCKED");
  assert.match(manual[0].summary, /exited with code 1/i);
});
