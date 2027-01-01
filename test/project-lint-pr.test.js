import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { access, chmod, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { verifyProjectLint } from "#root/omp-plugin/project-lint.js";
import {
  bindLint,
  installProjectEslint,
  makeTool,
  projectFixture,
  projectLintAdapter,
  writeProjectFile,
} from "#root/test/project-lint-fixture.js";

async function captureLintDelivery(root, paths) {
  return captureDeliveryScope({ repositoryRoot: root, baseRef: "HEAD", candidatePaths: paths });
}

function executePrLint(root, delivery, { changedPaths = delivery.changedPaths, budgetMs, env = {} } = {}) {
  const args = [fileURLToPath(projectLintAdapter)];
  if (budgetMs !== undefined) args.push(String(budgetMs));
  const execution = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: join(root, ".config"),
      SHELLCHECK_OPTS: "",
      RUBOCOP_OPTS: "",
      PATH: `${join(root, "tools")}:${process.env.PATH}`,
      OMP_VERIFIER_CHANGED_PATHS: JSON.stringify(changedPaths),
      OMP_VERIFIER_PR_SCOPE: JSON.stringify({ version: 1, ...delivery }),
      ...env,
    },
  });
  assert.ifError(execution.error);
  const result = JSON.parse(execution.stdout);
  result.exitCode = execution.status;
  return result;
}

test("when a selected Go path needs package analysis, both remedies offer a separate wider check", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const source = "-new file.go";
  await writeProjectFile(root, source, "package example\n");
  const wrapper = await makeTool(root, "wrapper");
  await bindLint(root, "go", [wrapper, "lint"]);

  // Act
  const result = await verifyProjectLint({ cwd: root, changedPaths: [source], changedFilesOnly: true });

  // Assert
  assert.equal(result.status, "BLOCKED");
  for (const message of [result.lintVerdicts, result.nextCheck]) {
    assert.match(message, /wider package-level analysis.*omp-verifier lint --budget-ms 60000 '\.\/-new file\.go'/);
    assert.doesNotMatch(message, /retry the same scope/);
  }
  await assert.rejects(access(join(root, "invocations.log")), { code: "ENOENT" });
});

test("when two files select one Go module, the report names the single wider invocation", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await writeProjectFile(root, "go.mod", "module example\n");
  await writeProjectFile(root, "first.go", "package example\n");
  await writeProjectFile(root, "second.go", "package example\n");
  const wrapper = await makeTool(root, "wrapper", { marker: "ran\n" });
  await bindLint(root, "go", [wrapper, "lint", "go"], { scope: "module" });

  // Act
  const result = await verifyProjectLint({
    cwd: root,
    changedPaths: ["first.go", "second.go"],
    changedFilesOnly: true,
    goModules: ["."],
  });

  // Assert
  assert.equal(result.status, "PASS");
  assert.match(result.summary, /go \(\.\) · whole module: .*wrapper lint go/);
  assert.equal(await readFile(join(root, "invocations.log"), "utf8"), "ran\n");
});

test("when a module opts in locally, a pinned delivery still refuses its wider command", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await writeProjectFile(root, "go.mod", "module example\n");
  await writeProjectFile(root, "main.go", "package example\n");
  const wrapper = await makeTool(root, "wrapper");
  await bindLint(root, "go", [wrapper, "lint"], { scope: "module" });
  const delivery = await captureLintDelivery(root, ["main.go"]);

  // Act
  const result = executePrLint(root, delivery, {
    env: { OMP_VERIFIER_LINT_CHANGED_FILES_ONLY: "1", OMP_VERIFIER_LINT_GO_MODULES: '["."]' },
  });

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.match(result.lintVerdicts, /Go lint cannot be confined/);
  await assert.rejects(access(join(root, "invocations.log")), { code: "ENOENT" });
});

test("when Go needs wider scope, a failed ShellCheck process keeps its own recovery step", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await writeProjectFile(root, "main.go", "package example\n");
  await writeProjectFile(root, "run.sh", "#!/bin/sh\n");
  await makeTool(root, "shellcheck", { exitCode: 2 });
  const delivery = await captureLintDelivery(root, ["main.go", "run.sh"]);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.match(result.lintVerdicts, /wider package-level analysis/);
  assert.match(result.lintVerdicts, /shellcheck could not complete[\s\S]*resolve the execution problem/);
  assert.match(
    result.nextCheck,
    /main\.go.*Other checks: Resolve each reported violation or unavailable project\/tooling prerequisite, then rerun verifier:project-lint\./,
  );
});

const disposableWrapper = `#!/bin/sh
if [ "$1" = lint ] && [ "$2" = api ]; then
  shift 2
  exec docker compose run --rm --no-deps -T api npm run lint -- --no-fix "$@"
fi
exit 2
`;

async function disposableLintProject(t, wrapper, scripts) {
  const root = await projectFixture(t);
  await writeProjectFile(root, "bin/dev", wrapper);
  await chmod(join(root, "bin/dev"), 0o755);
  await writeProjectFile(root, "api/package.json", JSON.stringify({ scripts }));
  await bindLint(join(root, "api"), "javascript", ["../bin/dev", "lint", "api"], { appendPaths: true });
  return root;
}

test("when bin/dev starts a disposable service, only selected package files determine the ESLint verdict", async (t) => {
  // Arrange
  const root = await disposableLintProject(t, disposableWrapper, { lint: "eslint --max-warnings 0" });
  await writeProjectFile(root, "api/src/one file.ts", "export const enabled = true;\n");
  await writeProjectFile(root, "api/test/one.ts", "export const expected = true;\n");
  await writeProjectFile(root, "api/unrelated.ts", "const broken = ;\n");
  const delivery = await captureLintDelivery(root, ["api/src/one file.ts", "api/test/one.ts"]);
  await installProjectEslint(root);
  await writeProjectFile(
    root,
    "api/eslint.config.mjs",
    `export default [{ files: ["**/*.ts"], rules: { "no-undef": "error" } }];\n`,
  );
  await writeProjectFile(
    root,
    "tools/docker",
    `#!/bin/sh
printf '%s\\n' "$@" > called
shift 10
exec ../node_modules/.bin/eslint --max-warnings 0 "$@"
`,
  );
  await chmod(join(root, "tools/docker"), 0o755);

  // Act
  const clean = executePrLint(root, delivery);
  const cleanArguments = await readFile(join(root, "api/called"), "utf8");
  await writeProjectFile(root, "api/test/one.ts", "missing();\n");
  const brokenDelivery = await captureLintDelivery(root, delivery.changedPaths);
  const broken = executePrLint(root, brokenDelivery);

  // Assert
  assert.equal(clean.status, "PASS", clean.evidence);
  assert.equal(clean.exitCode, 0);
  assert.equal(
    cleanArguments,
    "compose\nrun\n--rm\n--no-deps\n-T\napi\nnpm\nrun\nlint\n--\n--no-fix\n--\nsrc/one file.ts\ntest/one.ts\n",
  );
  assert.equal(broken.status, "FAIL", broken.evidence);
  assert.equal(broken.exitCode, 1);
  assert.match(broken.evidence, /no-undef/);
  assert.doesNotMatch(broken.evidence, /unrelated/);
});

test("when bin/dev ignores selected paths, project lint explains refusal without starting Docker", async (t) => {
  // Arrange
  const wrapper = disposableWrapper.replace('"$@"', ".");
  const root = await disposableLintProject(t, wrapper, { lint: "eslint" });
  await makeTool(root, "docker", { marker: "unexpected" });
  await writeProjectFile(root, "api/src/one file.ts", "export const enabled = true;\n");
  await writeProjectFile(root, "api/test/one.ts", "export const expected = true;\n");
  const delivery = await captureLintDelivery(root, ["api/src/one file.ts", "api/test/one.ts"]);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  assert.equal(result.evidence.match(/Cannot constrain opaque/g)?.length, 1);
  assert.match(
    result.evidence,
    /from api \(not a Verifier PASS\): \.\.\/bin\/dev lint api 'src\/one file.ts' test\/one.ts/,
  );
  assert.match(result.lintVerdicts, /no command ran/);
  assert.match(result.lintVerdicts, /disposable Compose forwarder/);
  assert.doesNotMatch(result.lintVerdicts, /retry/);
  await assert.rejects(access(join(root, "invocations.log")), { code: "ENOENT" });
});

test("when an opaque wrapper selects a glob-like filename, lint keeps the binding remedy without manual argv", async (t) => {
  // Arrange
  const wrapper = disposableWrapper.replace('"$@"', ".");
  const root = await disposableLintProject(t, wrapper, { lint: "eslint" });
  await makeTool(root, "docker", { marker: "unexpected" });
  const path = "api/test/[case].ts";
  await writeProjectFile(root, path, "export const expected = true;\n");
  const delivery = await captureLintDelivery(root, [path]);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  assert.match(result.evidence, /Cannot constrain opaque/);
  assert.match(result.lintVerdicts, /Bind direct eslint/);
  assert.doesNotMatch(result.evidence, /Manual check from/);
  await assert.rejects(access(join(root, "invocations.log")), { code: "ENOENT" });
});

test("when detailed verdict rows exceed the output limit, retained evidence still explains the refusal", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const paths = [];
  for (let index = 0; index < 55; index++) {
    const directory = `package-${index}`;
    const path = `${directory}/selected.ts`;
    await writeProjectFile(root, `${directory}/package.json`, "{}\n");
    await writeProjectFile(root, path, "export const enabled = true;\n");
    await bindLint(join(root, directory), "javascript", ["../bin/dev", "lint", directory], { appendPaths: true });
    paths.push(path);
  }
  const compactDelivery = await captureLintDelivery(root, paths.slice(0, 18));
  const overflowDelivery = await captureLintDelivery(root, paths);

  // Act
  const result = executePrLint(root, compactDelivery);
  const overflow = executePrLint(root, overflowDelivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  assert.equal(result.lintVerdicts, undefined);
  assert.match(result.evidence, /Unsupported changed-file lint binding; no command ran/);
  assert.match(
    result.evidence,
    /Bind direct eslint \(appendPaths: true, no fixed targets\) or use the disposable Compose forwarder/,
  );
  assert.match(result.nextCheck, /disposable Compose forwarder/);
  assert.equal(overflow.status, "BLOCKED");
  assert.equal(overflow.exitCode, 1);
  assert.match(overflow.evidence, /Unsupported changed-file lint bindings were blocked/);
  assert.match(overflow.nextCheck, /Bind direct eslint.*disposable Compose forwarder/);
});

test("when rejected manual argv exceeds the evidence budget, lint omits the whole command", async (t) => {
  // Arrange
  const wrapper = disposableWrapper.replace('"$@"', ".");
  const root = await disposableLintProject(t, wrapper, { lint: "eslint" });
  const stem = "selected-".repeat(22);
  const paths = Array.from({ length: 24 }, (_, index) => `api/${stem}${index}.ts`);
  for (const path of paths) {
    await writeProjectFile(root, path, "export const enabled = true;\n");
  }
  const delivery = await captureLintDelivery(root, paths);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  assert.match(result.evidence, /Cannot constrain opaque/);
  assert.match(result.lintVerdicts, /Bind direct eslint/);
  assert.doesNotMatch(result.evidence, /Manual check from/);
});

async function disposableScriptDelivery(t, scripts) {
  const root = await disposableLintProject(t, disposableWrapper, scripts);
  await makeTool(root, "docker", { marker: "unexpected" });
  const path = "api/changed.ts";
  await writeProjectFile(root, path, "export const enabled = true;\n");
  const delivery = await captureLintDelivery(root, [path]);
  return { root, delivery };
}

test("when the disposable lint script names a fixed target, project lint refuses to start Docker", async (t) => {
  // Arrange
  const { root, delivery } = await disposableScriptDelivery(t, { lint: "eslint ." });

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  await assert.rejects(access(join(root, "invocations.log")), { code: "ENOENT" });
});

test("when the disposable lint script enables fixing, project lint refuses to start Docker", async (t) => {
  // Arrange
  const { root, delivery } = await disposableScriptDelivery(t, { lint: "eslint --fix" });

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  await assert.rejects(access(join(root, "invocations.log")), { code: "ENOENT" });
});

test("when the disposable lint script has a lifecycle hook, project lint refuses to start Docker", async (t) => {
  // Arrange
  const { root, delivery } = await disposableScriptDelivery(t, { lint: "eslint", prelint: "eslint ." });

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  assert.match(result.evidence, /does not support prelint or postlint scripts/);
  await assert.rejects(access(join(root, "invocations.log")), { code: "ENOENT" });
});

test("when Compose owns two packages, PR lint passes only their selected files alongside root ESLint", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await installProjectEslint(root);
  await bindLint(root, "javascript", ["eslint"], { appendPaths: true });
  await writeProjectFile(root, "eslint.config.mjs", `export default [{ rules: { "no-unused-vars": "error" } }];\n`);
  await writeProjectFile(root, "selected.js", "export const enabled = true;\n");
  for (const service of ["api", "web"]) {
    await writeProjectFile(root, `${service}/package.json`, "{}");
    await bindLint(
      join(root, service),
      "javascript",
      ["docker", "compose", "exec", "-T", service, "eslint", "--max-warnings", "0"],
      { appendPaths: true },
    );
    await writeProjectFile(root, `${service}/one file.js`, "export const enabled = true;\n");
    await writeProjectFile(root, `${service}/unrelated.js`, "const broken = ;\n");
  }
  await writeProjectFile(
    root,
    "tools/docker",
    `#!/bin/sh
printf '%s\\n' "$@" > called
shift 5
exec ../node_modules/.bin/eslint "$@"
`,
  );
  await chmod(join(root, "tools/docker"), 0o755);
  const delivery = await captureLintDelivery(root, ["selected.js", "api/one file.js", "web/one file.js"]);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "PASS", result.evidence);
  assert.equal(result.exitCode, 0);
  assert.match(result.evidence, /eslint --no-fix -- selected\.js/);
  for (const service of ["api", "web"]) {
    assert.equal(
      await readFile(join(root, service, "called"), "utf8"),
      `compose\nexec\n-T\n${service}\neslint\n--max-warnings\n0\n--no-fix\n--\none file.js\n`,
    );
  }
});

for (const args of [
  ["eslint", "."],
  ["sh", "-c", "eslint"],
  ["eslint", "--fix"],
  ["npm", "run", "lint"],
]) {
  test(`when Compose delegates to ${args.join(" ")}, PR lint blocks before invoking Docker`, async (t) => {
    // Arrange
    const root = await projectFixture(t);
    await bindLint(root, "javascript", ["docker", "compose", "exec", "-T", "api", ...args], { appendPaths: true });
    await makeTool(root, "docker", { marker: "unexpected" });
    await writeProjectFile(root, "user.js", "export const user = true;\n");
    const delivery = await captureLintDelivery(root, ["user.js"]);

    // Act
    const result = executePrLint(root, delivery);

    // Assert
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.exitCode, 1);
    await assert.rejects(access(join(root, "invocations.log")), { code: "ENOENT" });
  });
}

test("when a Compose service is down, PR lint reports the runtime error rather than a violation", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await bindLint(root, "javascript", ["docker", "compose", "exec", "-T", "api", "eslint"], { appendPaths: true });
  await makeTool(root, "docker", { exitCode: 1, stderr: "service api is not running" });
  await writeProjectFile(root, "user.js", "export const user = true;\n");
  const delivery = await captureLintDelivery(root, ["user.js"]);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  assert.match(result.evidence, /service api is not running/);
});

test("when a PR changes ESLint source and config, lint narrows a broad script while retaining warning policy", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const selectedPath = "- selected file.js";
  const ignoredPath = "ignored file.js";
  const unrelatedPath = "unchanged-invalid.js";
  await writeProjectFile(root, unrelatedPath, "const broken = ;\n");
  execFileSync("git", ["-C", root, "add", unrelatedPath]);
  execFileSync("git", ["-C", root, "commit", "--quiet", "-m", "track unrelated invalid source"]);
  await writeProjectFile(root, "package.json", JSON.stringify({ scripts: { lint: "eslint . --max-warnings 0" } }));
  await writeProjectFile(
    root,
    "eslint.config.mjs",
    `export default [
    { ignores: [${JSON.stringify(ignoredPath)}] },
    { files: ["**/*.js", "**/*.mjs"], rules: { "no-unused-vars": "warn" } },
  ];\n`,
  );
  await writeProjectFile(root, selectedPath, "export const selected = true;\n");
  await writeProjectFile(root, ignoredPath, "const broken = ;\n");
  await installProjectEslint(root);
  await makeTool(root, "npm", { exitCode: 2, marker: "unexpected npm script\n" });
  const delivery = await captureLintDelivery(root, [selectedPath, ignoredPath, "package.json", "eslint.config.mjs"]);

  // Act
  const scoped = executePrLint(root, delivery, { changedPaths: [...delivery.changedPaths, unrelatedPath] });
  const explicit = await verifyProjectLint({ cwd: root, changedPaths: ["package.json"] });
  await writeProjectFile(root, selectedPath, "const unused = true;\n");
  const warned = executePrLint(root, await captureLintDelivery(root, [selectedPath]));

  // Assert
  assert.equal(scoped.status, "PASS");
  assert.equal(scoped.exitCode, 0);
  assert.match(scoped.evidence, /selected file\.js/);
  assert.doesNotMatch(scoped.evidence, /ignored file\.js|unchanged-invalid\.js/);
  assert.equal(explicit.status, "FAIL");
  assert.match(explicit.evidence, /unchanged-invalid\.js/);
  assert.equal(warned.status, "FAIL");
  assert.equal(warned.exitCode, 1);
  assert.match(warned.evidence, /no-unused-vars/);
  await assert.rejects(access(join(root, "invocations.log")));
});

test("when a PR lint script selects a directory, lint only passes changed files within that directory", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const selectedPath = "scripts/selected script.sh";
  const excludedPath = "other/excluded.sh";
  await writeProjectFile(root, selectedPath, "#!/bin/sh\n");
  await writeProjectFile(root, excludedPath, "#!/bin/sh\n");
  await writeProjectFile(root, "tools/shellcheck", `#!/bin/sh\nprintf '%s\\n' "$@" > invocations.log\n`);
  await chmod(join(root, "tools/shellcheck"), 0o755);
  await writeProjectFile(
    root,
    "package.json",
    JSON.stringify({ scripts: { lint: "shellcheck scripts --exclude SC2034" } }),
  );
  const delivery = await captureLintDelivery(root, [selectedPath, excludedPath]);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "PASS");
  assert.equal(result.exitCode, 0);
  assert.equal(
    await readFile(join(root, "invocations.log"), "utf8"),
    "--exclude\nSC2034\n--\nscripts/selected script.sh\n",
  );
});

test("when a PR changes only lint config, lint returns N/A without starting a command", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await writeProjectFile(root, "unrelated.js", "const broken = ;\n");
  await writeProjectFile(root, "eslint.config.mjs", "export default [];\n");
  await writeProjectFile(root, "package.json", JSON.stringify({ scripts: { lint: "eslint ." } }));
  await makeTool(root, "eslint", { marker: "unexpected eslint invocation\n" });
  const delivery = await captureLintDelivery(root, ["package.json", "eslint.config.mjs"]);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "N/A");
  assert.equal(result.exitCode, 0);
  await assert.rejects(access(join(root, "invocations.log")));
});

for (const [kind, expectedReason] of [
  ["package lifecycle", /lifecycle hooks/],
  ["execution wrapper", /not invoke npm scripts or bypass/],
  ["opaque binding", /Cannot constrain opaque/],
  ["broad binding", /Cannot safely narrow lint target/],
  ["package glob", /Cannot safely narrow lint target/],
  ["native Go", /package-level analysis/],
]) {
  test(`when PR lint cannot narrow a ${kind}, it reports BLOCKED without executing the command`, async (t) => {
    // Arrange
    const root = await projectFixture(t);
    const source = kind === "native Go" ? "main.go" : "src/app.js";
    await writeProjectFile(root, source, kind === "native Go" ? "package main\n" : "export const app = true;\n");
    const marker = "unexpected lint execution\n";
    await makeTool(root, "eslint", { marker });
    await makeTool(root, "npm", { marker });
    const wrapper = await makeTool(root, "wrapper", { marker });
    if (kind === "native Go") {
      await writeProjectFile(root, ".golangci.yml", "version: '2'\n");
      await makeTool(root, "golangci-lint", { marker });
    } else if (kind === "package lifecycle") {
      await writeProjectFile(
        root,
        "package.json",
        JSON.stringify({ scripts: { lint: "eslint .", prelint: "exit 2" } }),
      );
    } else if (kind === "execution wrapper") {
      await writeProjectFile(root, "package.json", JSON.stringify({ scripts: { lint: "eslint src" } }));
      await writeProjectFile(root, ".omp-verifier.json", JSON.stringify({ lint: { executionWrapper: [wrapper] } }));
    } else if (kind === "package glob") {
      await writeProjectFile(root, "package.json", JSON.stringify({ scripts: { lint: "eslint src/*.js" } }));
    } else {
      const command = kind === "opaque binding" ? [wrapper, "lint"] : ["eslint", "."];
      await bindLint(root, "javascript", command, { appendPaths: true });
    }
    const delivery = await captureLintDelivery(root, [source]);

    // Act
    const result = executePrLint(root, delivery);

    // Assert
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.exitCode, 1);
    assert.match(result.evidence, expectedReason);
    await assert.rejects(access(join(root, "invocations.log")));
  });
}

test("when a direct PR lint binding appends selected paths, it preserves each argv and excludes deletions", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const selectedPath = "- selected file.sh";
  const removedPath = "removed.sh";
  await writeProjectFile(root, removedPath, "#!/bin/sh\n");
  execFileSync("git", ["-C", root, "add", removedPath]);
  execFileSync("git", ["-C", root, "commit", "--quiet", "-m", "track removed source"]);
  await rm(join(root, removedPath));
  await writeProjectFile(root, selectedPath, "#!/bin/sh\necho selected\n");
  await writeProjectFile(root, "tools/shellcheck", `#!/bin/sh\nprintf '%s\\n' "$@" > invocations.log\n`);
  await chmod(join(root, "tools/shellcheck"), 0o755);
  await bindLint(root, "shell", ["shellcheck", "--exclude", "SC2034"], { appendPaths: true });
  const delivery = await captureLintDelivery(root, [selectedPath, removedPath]);
  await writeProjectFile(root, removedPath, "#!/bin/sh\n");

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.deepEqual(delivery.deletedPaths, [removedPath]);
  assert.equal(result.status, "PASS");
  assert.equal(result.exitCode, 0);
  assert.equal(await readFile(join(root, "invocations.log"), "utf8"), "--exclude\nSC2034\n--\n./- selected file.sh\n");
});

for (const [source, bindingArguments, config, env, reason] of [
  ["a ShellCheck external-sources flag", ["-x"], {}, {}, /Lint option -x/],
  ["a ShellCheck file-list flag", ["--files-from=paths.txt"], {}, {}, /Lint option --files-from/],
  [
    "a ShellCheck rc file",
    [],
    { ".shellcheckrc": "external-sources=true\n" },
    {},
    /enables ShellCheck external sources/,
  ],
  ["SHELLCHECK_OPTS", [], {}, { SHELLCHECK_OPTS: "--files-from paths.txt" }, /SHELLCHECK_OPTS adds opaque argv/],
]) {
  test(`when ${source} can add PR lint targets, ShellCheck is not started`, async (t) => {
    // Arrange
    const root = await projectFixture(t);
    await writeProjectFile(root, "script.sh", "#!/bin/sh\n. ./unrelated.sh\n");
    await bindLint(root, "shell", ["shellcheck", ...bindingArguments], { appendPaths: true });
    await makeTool(root, "shellcheck", { marker: "unexpected ShellCheck execution\n" });
    for (const [path, contents] of Object.entries(config)) await writeProjectFile(root, path, contents);
    const delivery = await captureLintDelivery(root, ["script.sh"]);

    // Act
    const result = executePrLint(root, delivery, { env });

    // Assert
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.exitCode, 1);
    assert.match(result.evidence, reason);
    await assert.rejects(access(join(root, "invocations.log")));
  });
}

test("when .rubocop supplies implicit targets, PR lint refuses to start RuboCop", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await writeProjectFile(root, "selected.rb", "puts 'selected'\n");
  await writeProjectFile(root, ".rubocop", ".\n");
  await bindLint(root, "ruby", ["rubocop"], { appendPaths: true });
  await makeTool(root, "rubocop", { marker: "unexpected RuboCop execution\n" });
  const delivery = await captureLintDelivery(root, ["selected.rb"]);

  // Act
  const result = executePrLint(root, delivery);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  assert.match(result.evidence, /RuboCop adds opaque argv/);
  await assert.rejects(access(join(root, "invocations.log")));
});

test("when PR lint times out, retry guidance preserves the original delivery scope", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await writeProjectFile(root, "script.sh", "#!/bin/sh\n");
  await writeProjectFile(root, "tools/shellcheck", "#!/bin/sh\nsleep 2\n");
  await chmod(join(root, "tools/shellcheck"), 0o755);
  const delivery = await captureLintDelivery(root, ["script.sh"]);

  // Act
  const result = executePrLint(root, delivery, { budgetMs: 500 });

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.equal(result.exitCode, 1);
  assert.equal(result.lintBudgetExhaustedMs, 500);
  assert.match(result.nextCheck, /automatic --full.*same scope.*--lint-budget-ms/);
  assert.match(result.nextCheck, /handoff check/);
  assert.doesNotMatch(result.nextCheck, /lint --budget-ms/);
});
