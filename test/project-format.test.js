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

test("when the root manifest is malformed, formatting identifies the prerequisite without exposing its contents", async (t) => {
  // Arrange
  const root = await checkoutFixture(t);
  await writeFile(join(root, "package.json"), "private-invalid-content");
  await writeFile(join(root, "value.js"), "export default 1;\n");

  // Act
  const result = await checkProjectFormat(root, ["value.js"]);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.evidence, "Expected valid JSON configuration in package.json");
});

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

test("when formatting is corrected, the check changes from FAIL to PASS without rewriting files", async (t) => {
  // Arrange
  const root = await checkoutWithPrettier(t);
  const path = "changed report.js";
  const file = join(root, path);
  const misformatted = 'export const message={status:"ready"};\n';
  await writeFile(join(root, ".prettierrc.json"), '{"singleQuote":true,"semi":false}\n');
  await writeFile(join(root, "unselected.js"), misformatted);
  await writeFile(file, misformatted);

  // Act and Assert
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

test("when a checkout uses a native Prettier configuration, applies its options to selected files", async (t) => {
  // Arrange
  const configurations = {
    "package.yaml": "prettier:\n  semi: false\n",
    ".prettierrc": "semi: false\n",
    ".prettierrc.yaml": "semi: false\n",
    ".prettierrc.yml": "semi: false\n",
    ".prettierrc.json5": "{ semi: false, }\n",
    ".prettierrc.toml": "semi = false\n",
    "prettier.config.mjs": "export default { semi: false };\n",
  };

  for (const [name, config] of Object.entries(configurations)) {
    await t.test(name, async (context) => {
      const root = await checkoutWithPrettier(context);
      await writeFile(join(root, name), config);
      await writeFile(join(root, "matching.js"), "export const value = 1\n");
      await writeFile(join(root, "mismatch.js"), "export const value = 1;\n");

      // Act
      const matching = await checkProjectFormat(root, ["matching.js"]);
      const mismatch = await checkProjectFormat(root, ["mismatch.js"]);

      // Assert
      assert.equal(matching.status, "PASS", matching.evidence);
      assert.equal(mismatch.status, "FAIL", mismatch.evidence);
      assert.equal(await readFile(join(root, "mismatch.js"), "utf8"), "export const value = 1;\n");
    });
  }
});

test("when YAML selects a plugin for an override, checks files supported by that plugin", async (t) => {
  // Arrange
  const root = await checkoutWithPrettier(t);
  await writeFile(
    join(root, ".prettierrc.yaml"),
    "overrides:\n  - files: '*.custom'\n    options:\n      plugins: ['./formatter.mjs']\n",
  );
  await writeFile(
    join(root, "formatter.mjs"),
    `
    export const languages = [{ name: "Custom", extensions: [".custom"], parsers: ["custom"] }];
    export const parsers = {
      custom: { parse: (text) => ({ text }), astFormat: "custom", locStart: () => 0, locEnd: (node) => node.text.length }
    };
    export const printers = { custom: { print: (path) => path.node.text.trim() + "\\n" } };
  `,
  );
  await writeFile(join(root, "value.custom"), "  example\n");

  // Act
  const result = await checkProjectFormat(root, ["value.custom"]);

  // Assert
  assert.equal(result.status, "FAIL", result.evidence);
  assert.equal(result.evidence, '"value.custom"');
  assert.equal(await readFile(join(root, "value.custom"), "utf8"), "  example\n");
});

test("when Prettier cannot parse selected source, reports an execution error rather than a formatting violation", async (t) => {
  // Arrange
  const root = await checkoutWithPrettier(t);
  await writeFile(join(root, "broken.js"), "export const privateValue = ;\n");

  // Act
  const result = await checkProjectFormat(root, ["broken.js"]);

  // Assert
  assert.equal(result.status, "ERROR");
  assert.equal(result.evidence, '"broken.js"');
  assert.match(result.nextCheck, /formatter in check mode/);
});

test("when a configured Prettier plugin is unavailable, reports a blocker instead of using defaults", async (t) => {
  // Arrange
  const root = await checkoutWithPrettier(t);
  await writeFile(join(root, ".prettierrc.yaml"), "plugins: ['./missing-formatter.mjs']\n");
  await writeFile(join(root, "value.js"), "export const value = 1;\n");

  // Act
  const result = await checkProjectFormat(root, ["value.js"]);

  // Assert
  assert.equal(result.status, "BLOCKED", result.evidence);
  assert.equal(result.evidence, '"value.js"');
  assert.match(result.nextCheck, /plugins/);
});

test("when Prettier discovers a config above the checkout, does not load it", async (t) => {
  // Arrange
  const parent = await checkoutWithPrettier(t);
  const root = join(parent, "nested-checkout");
  await mkdir(root);
  execFileSync("git", ["init", "--quiet", root]);
  await declarePrettier(root);
  await cp(join(parent, "node_modules"), join(root, "node_modules"), { recursive: true });
  await writeFile(join(parent, "prettier.config.mjs"), 'throw new Error("Parent configuration executed");\n');
  await writeFile(join(root, "value.js"), "export const value = 1;\n");

  // Act
  const result = await checkProjectFormat(root, ["value.js"]);

  // Assert
  assert.equal(result.status, "PASS", result.evidence);
});

test("when the checkout does not declare Prettier, formatting reports N/A", async (t) => {
  // Arrange
  const root = await checkoutFixture(t);
  await writeFile(join(root, "package.json"), '{"private":true}\n');
  await writeFile(join(root, "changed.js"), "export const value=1;\n");

  // Act
  const result = await checkProjectFormat(root, ["changed.js"]);

  // Assert
  assert.equal(result.status, "N/A", result.summary);
});

test("when all selected files are ignored or lack a parser, formatting reports N/A", async (t) => {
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

test("when an applicable nested Prettier config is present without a declaration, points to the setup without loading it", async (t) => {
  // Arrange
  const root = await checkoutFixture(t);
  await mkdir(join(root, "nested"));
  await writeFile(join(root, "nested", "prettier.config.mjs"), 'throw new Error("Configuration executed");\n');
  await writeFile(join(root, "nested", "changed.js"), "export const value = 1;\n");
  await writeFile(join(root, "unrelated.js"), "export const value = 1;\n");

  // Act
  const nested = await checkProjectFormat(root, ["nested/changed.js"]);
  const unrelated = await checkProjectFormat(root, ["unrelated.js"]);

  // Assert
  assert.equal(nested.status, "BLOCKED");
  assert.equal(nested.evidence, "nested/prettier.config.mjs");
  assert.match(nested.nextCheck, /Declare Prettier 3/);
  assert.equal(unrelated.status, "N/A");
});

test("when declared Prettier is not installed, formatting reports BLOCKED", async (t) => {
  // Arrange
  const root = await checkoutFixture(t);
  await declarePrettier(root);
  await writeFile(join(root, "changed.js"), "export const value=1;\n");

  // Act
  const result = await checkProjectFormat(root, ["changed.js"]);

  // Assert
  assert.equal(result.status, "BLOCKED", result.summary);
  assert.match(result.nextCheck, /Install the checkout's declared dependencies/);
});
