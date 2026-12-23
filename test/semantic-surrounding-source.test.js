import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { semanticContextMissing } from "#root/omp-plugin/semantic-context-missing.js";

import { captureSemanticContext } from "#root/omp-plugin/semantic-context.js";

async function captureFixture(t, before, after) {
  const repositoryRoot = await mkdtemp(join(tmpdir(), "omp-surrounding-source-"));
  t.after(() => rm(repositoryRoot, { recursive: true, force: true }));

  const git = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd: repositoryRoot,
      encoding: "utf8",
    }).trim();
  const write = (path, body) => writeFile(join(repositoryRoot, path), body);
  async function updateFiles(files) {
    for (const [path, body] of Object.entries(files)) {
      if (body === null) {
        await rm(join(repositoryRoot, path));
      } else {
        await write(path, body);
      }
    }
  }

  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Surrounding source tests");
  git("config", "user.email", "verifier-tests@example.invalid");
  await updateFiles(before);
  git("add", "--all");
  git("commit", "--quiet", "-m", "record base");
  const base = git("rev-parse", "HEAD");
  await updateFiles(after);
  git("add", "--all");
  git("commit", "--quiet", "-m", "record review tip");
  const head = git("rev-parse", "HEAD");
  const delivery = await captureDeliveryScope({ repositoryRoot, baseRef: base, reviewScope: "final" });

  return { repositoryRoot, delivery, base, head, write };
}

test("when a heading is selected for surrounding evidence, review captures a bounded window from the pinned head", async (t) => {
  // Arrange
  const path = "contract.js";
  const selector = "present:contract.js#L5";
  const before = [
    "// distant before sentinel",
    "export const source = 'pinned';",
    "export const options = {};",
    "",
    "import * as provider from './provider.js';",
    "export const start = provider.start;",
    "export const stop = provider.stop;",
    "// distant after sentinel",
  ].join("\n");
  const after = before.replace("import * as", "// Provider lifecycle\nimport * as");
  const fixture = await captureFixture(
    t,
    { [path]: before, "AGENTS.md": "Review exported declarations.\n" },
    { [path]: after },
  );
  await fixture.write(path, after.replace("'pinned'", "'working tree only'"));
  const options = { repositoryRoot: fixture.repositoryRoot, delivery: fixture.delivery, changedPaths: [path] };

  // Act
  const initial = await captureSemanticContext(options);
  const captured = await captureSemanticContext({ ...options, surroundingPaths: [selector] });

  // Assert
  assert.deepEqual(initial.context.targetedContext, []);
  assert.deepEqual(captured.context.changedCode, initial.context.changedCode);
  assert.deepEqual(captured.context.projectGuidance, initial.context.projectGuidance);
  assert.deepEqual(captured.context.targetedContext, [
    {
      path,
      state: "present",
      reference: `${fixture.head}:contract.js`,
      source: "supporting-hunk",
      selector,
      partial: true,
      startLine: 2,
      endLine: 4,
      content: "export const source = 'pinned';\nexport const options = {};\n",
    },
    {
      path,
      state: "present",
      reference: `${fixture.head}:contract.js`,
      source: "supporting-hunk",
      selector,
      partial: true,
      startLine: 6,
      endLine: 8,
      content:
        "import * as provider from './provider.js';\nexport const start = provider.start;\nexport const stop = provider.stop;",
    },
  ]);
});

test("when a changed line ends the file without a newline, review captures only its available neighbors", async (t) => {
  // Arrange
  const fixture = await captureFixture(
    t,
    { "single.js": "// old", "pair.js": "// stable\n// old" },
    { "single.js": "// new", "pair.js": "// stable\n// new" },
  );

  // Act
  const { context } = await captureSemanticContext({
    repositoryRoot: fixture.repositoryRoot,
    delivery: fixture.delivery,
    changedPaths: ["single.js", "pair.js"],
    surroundingPaths: ["present:single.js#L1", "present:pair.js#L2"],
  });

  // Assert
  assert.deepEqual(context.missingContextPaths, []);
  assert.deepEqual(
    context.targetedContext.map(({ path, startLine, endLine, content }) => ({ path, startLine, endLine, content })),
    [{ path: "pair.js", startLine: 1, endLine: 1, content: "// stable" }],
  );
});

test("when a selected line is removed from a renamed file, review uses the old blob at its original coordinates", async (t) => {
  // Arrange
  const source = "before #L9.js";
  const path = "after name.js";
  const selector = "deleted:after name.js#L2";
  const retained = [
    "export const unchangedDeclaration = 'the declaration belongs to both names';",
    "export const stableProvider = 'the provider is stable across the path move';",
    "export const stableConfiguration = 'this stays stable across the path move';",
  ];
  const before = [retained[0], "export const removed = true;", retained[1], retained[2]].join("\n");
  const fixture = await captureFixture(t, { [source]: before }, { [source]: null, [path]: retained.join("\n") });

  // Act
  const { context } = await captureSemanticContext({
    repositoryRoot: fixture.repositoryRoot,
    delivery: fixture.delivery,
    changedPaths: [path],
    surroundingPaths: [selector],
  });

  // Assert
  assert.deepEqual(context.targetedContext, [
    {
      path,
      state: "deleted",
      reference: `${fixture.base}:before #L9.js`,
      source: "supporting-hunk",
      selector,
      partial: true,
      startLine: 1,
      endLine: 1,
      content: "export const unchangedDeclaration = 'the declaration belongs to both names';",
    },
    {
      path,
      state: "deleted",
      reference: `${fixture.base}:before #L9.js`,
      source: "supporting-hunk",
      selector,
      partial: true,
      startLine: 3,
      endLine: 4,
      content:
        "export const stableProvider = 'the provider is stable across the path move';\nexport const stableConfiguration = 'this stays stable across the path move';",
    },
  ]);
});

test("when surrounding windows overlap, review captures each unchanged line once and omits changed lines", async (t) => {
  // Arrange
  const path = "values.js";
  const before = "one\ntwo\nthree\nold A\nold B\nold C\nseven\neight\nnine";
  const after = "one\ntwo\nthree\nnew A\nnew B\nnew C\nseven\neight\nnine";
  const fixture = await captureFixture(t, { [path]: before }, { [path]: after });

  // Act
  const { context } = await captureSemanticContext({
    repositoryRoot: fixture.repositoryRoot,
    delivery: fixture.delivery,
    changedPaths: [path],
    surroundingPaths: ["present:values.js#L4", "present:values.js#L6", "present:values.js#L5", "present:values.js#L4"],
  });

  // Assert
  assert.deepEqual(
    context.targetedContext.map(({ selector, startLine, endLine, content }) => [selector, startLine, endLine, content]),
    [
      ["present:values.js#L4", 1, 3, "one\ntwo\nthree"],
      ["present:values.js#L4", 7, 7, "seven"],
      ["present:values.js#L6", 8, 9, "eight\nnine"],
    ],
  );
});

test("when a file is fully deleted, requesting surrounding lines leaves its evidence fingerprint unchanged", async (t) => {
  // Arrange
  const path = "removed.js";
  const fixture = await captureFixture(t, { [path]: "first\nsecond\nthird\n" }, { [path]: null });
  const options = { repositoryRoot: fixture.repositoryRoot, delivery: fixture.delivery, changedPaths: [path] };

  // Act
  const initial = await captureSemanticContext(options);
  const captured = await captureSemanticContext({ ...options, surroundingPaths: ["deleted:removed.js#L2"] });

  // Assert
  assert.equal(captured.fingerprint, initial.fingerprint);
});

test("when surrounding selectors do not identify exact selected paths and side-specific changed lines in a pinned review, capture rejects them", async (t) => {
  // Arrange
  const path = "values.js";
  const other = "unselected.js";
  const fixture = await captureFixture(
    t,
    {
      [path]: "stable\nold\nlast\n",
      [other]: "unselected old",
    },
    {
      [path]: "stable\nlast\n",
      [other]: "unselected new",
    },
  );
  const options = { repositoryRoot: fixture.repositoryRoot, delivery: fixture.delivery, changedPaths: [path] };

  // Act and Assert
  await assert.rejects(
    captureSemanticContext({ ...options, surroundingPaths: ["present:values.js#L2"] }),
    /exact changed line on the selected side/,
  );
  await assert.rejects(
    captureSemanticContext({ ...options, surroundingPaths: ["deleted:values.js#L1"] }),
    /exact changed line on the selected side/,
  );
  await assert.rejects(
    captureSemanticContext({ ...options, surroundingPaths: ["present:unselected.js#L1"] }),
    /exact selected changed path/,
  );
  await assert.rejects(
    captureSemanticContext({ ...options, surroundingPaths: ["deleted:./values.js#L2"] }),
    /exact selected changed path/,
  );
  await assert.rejects(
    captureSemanticContext({ ...options, surroundingPaths: ["deleted:values.js#L1-L2"] }),
    /exact-selected-path>#L<changed-line>/,
  );
  await assert.rejects(
    captureSemanticContext({ ...options, delivery: undefined, surroundingPaths: ["deleted:values.js#L2"] }),
    /requires a pinned commit or final hunk review/,
  );
  const tooMany = Array.from({ length: 9 }, (_, index) => `deleted:values.js#L${index + 1}`);
  await assert.rejects(captureSemanticContext({ ...options, surroundingPaths: tooMany }), /at most 8 selectors/);
});

test("when surrounding evidence spans selected files, capture applies one aggregate byte allowance", async (t) => {
  // Arrange
  const adjacent = "é".repeat(4_001);
  const fixture = await captureFixture(
    t,
    {
      "a.js": `${adjacent}\n`,
      "b.js": `${adjacent}\n`,
    },
    {
      "a.js": `${adjacent}\n// a heading`,
      "b.js": `${adjacent}\n// b heading`,
    },
  );

  // Act
  const captured = await captureSemanticContext({
    repositoryRoot: fixture.repositoryRoot,
    delivery: fixture.delivery,
    changedPaths: ["a.js", "b.js"],
    surroundingPaths: ["present:a.js#L2", "present:b.js#L2"],
  });

  // Assert
  const { targetedContext } = captured.context;
  assert.equal(targetedContext[0].content, adjacent);
  assert.deepEqual(targetedContext[1], {
    path: "b.js",
    source: "supporting-hunk",
    selector: "present:b.js#L2",
    state: "unavailable",
    reason: "surrounding lines exceed the remaining 7998-byte surrounding evidence allowance",
  });
  assert.match(
    semanticContextMissing(["changed-code"], captured).join("\n"),
    /could not capture surrounding lines for present:b\.js#L2: surrounding lines exceed the remaining 7998-byte surrounding evidence allowance/,
  );
});

test("when surrounding evidence exceeds the original review's remaining budget, capture marks it unavailable", async (t) => {
  // Arrange
  const path = "capacity.js";
  const before = `${"a".repeat(14_000)}\n`;
  const after = `${before}${`${"b".repeat(9_400)}\n`.repeat(26)}`;
  const fixture = await captureFixture(t, { [path]: before }, { [path]: after });

  // Act
  const { context } = await captureSemanticContext({
    repositoryRoot: fixture.repositoryRoot,
    delivery: fixture.delivery,
    changedPaths: [path],
    maxSourceBytes: 256_000,
    surroundingPaths: ["present:capacity.js#L2"],
  });

  // Assert
  assert.deepEqual(context.missingChangedPaths, []);
  assert.equal(context.evidenceBudget.maxBytes, 256_000);
  assert.equal(context.targetedContext[0].selector, "present:capacity.js#L2");
  assert.match(context.targetedContext[0].reason, /256000-byte evidence limit reached/);
});
