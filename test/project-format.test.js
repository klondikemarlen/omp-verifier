import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkProjectFormat } from "#root/omp-plugin/project-format.js";

async function checkoutFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "omp-verifier-project-format-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = await realpath(directory);
  execFileSync("git", ["init", "--quiet", root]);
  return root;
}

async function declarePrettier(root) {
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ private: true, devDependencies: { prettier: "^3.0.0" } }),
  );
}

async function checkoutWithPrettier(t) {
  const root = await checkoutFixture(t);
  await declarePrettier(root);

  const installedPackage = dirname(fileURLToPath(import.meta.resolve("prettier/package.json")));
  const nodeModules = join(root, "node_modules");
  await mkdir(nodeModules);
  await cp(installedPackage, join(nodeModules, "prettier"), {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
  });
  return root;
}

test("fails on a formatting mismatch without rewriting the file and passes when it is corrected", async (t) => {
  // Arrange
  const root = await checkoutWithPrettier(t);
  const path = "changed report.js";
  const file = join(root, path);
  const misformatted = 'export const message={status:"ready"};\n';
  await writeFile(join(root, ".prettierrc.json"), '{"singleQuote":true,"semi":false}\n');
  await writeFile(join(root, "unselected.js"), misformatted);
  await writeFile(file, misformatted);

  // Act and assert
  const mismatch = await checkProjectFormat(root, [path]);
  assert.equal(mismatch.status, "FAIL", mismatch.summary);
  assert.equal(await readFile(file, "utf8"), misformatted);

  const corrected = "export const message = { status: 'ready' }\n";
  await writeFile(file, corrected);
  const matching = await checkProjectFormat(root, [path]);
  assert.equal(matching.status, "PASS", matching.summary);
  assert.equal(await readFile(file, "utf8"), corrected);
  assert.equal(await readFile(join(root, "unselected.js"), "utf8"), misformatted);
});

test("reports N/A when the checkout does not declare Prettier", async (t) => {
  // Arrange
  const root = await checkoutFixture(t);
  await writeFile(join(root, "package.json"), '{"private":true}\n');
  await writeFile(join(root, "changed.js"), "export const value=1;\n");

  // Act
  const result = await checkProjectFormat(root, ["changed.js"]);

  // Assert
  assert.equal(result.status, "N/A", result.summary);
});

test("reports N/A when selected files are ignored by Prettier or have no supported parser", async (t) => {
  // Arrange
  const root = await checkoutWithPrettier(t);
  await writeFile(join(root, ".prettierignore"), "ignored.js\n");
  await writeFile(join(root, "ignored.js"), "export const value=1;\n");
  await writeFile(join(root, "unsupported.rb"), 'puts "ready"\n');

  // Act
  const result = await checkProjectFormat(root, ["ignored.js", "unsupported.rb"]);

  // Assert
  assert.equal(result.status, "N/A", result.summary);
});

test("reports BLOCKED when the checkout declares Prettier but has not installed it", async (t) => {
  // Arrange
  const root = await checkoutFixture(t);
  await declarePrettier(root);
  await writeFile(join(root, "changed.js"), "export const value=1;\n");

  // Act
  const result = await checkProjectFormat(root, ["changed.js"]);

  // Assert
  assert.equal(result.status, "BLOCKED", result.summary);
});
