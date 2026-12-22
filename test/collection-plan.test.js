import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { collectionPlan } from "#root/omp-plugin/collection-plan.js";

async function projectFixture(t, verifications) {
  const root = await mkdtemp(join(tmpdir(), "verifier-collection-plan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "checkout");
  const packageDirectory = join(root, "node_modules");
  const provider = join(packageDirectory, "publisher");
  await mkdir(cwd);
  await mkdir(provider, { recursive: true });
  const git = (...args) => execFileSync("git", ["--literal-pathspecs", ...args], { cwd });
  git("init", "--quiet");

  for (const check of verifications) {
    if (check.mode !== "agentic") continue;

    await writeFile(join(provider, "standard.md"), "Source rejects invalid inputs.\n");
    await writeFile(
      join(provider, check.contract),
      JSON.stringify({
        version: 1,
        standardId: check.id,
        source: "./standard.md",
        gold: "Source rejects invalid inputs.",
        requiredContext: ["changed-code"],
        rubric: [
          {
            id: "validation",
            question: "Does the source reject invalid inputs?",
          },
        ],
      }),
    );
  }
  await writeFile(join(provider, "check.mjs"), 'throw new Error("Planning must not execute a provider");\n');
  await writeFile(
    join(provider, "package.json"),
    JSON.stringify({
      name: "publisher",
      version: "1.0.0",
      omp: {
        extensions: ["./index.js"],
        verifications,
      },
    }),
  );

  async function write(path, contents = "export const valid = true;\n") {
    const file = join(cwd, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }

  function plan(options) {
    return collectionPlan({ cwd, packageDirectory, tier: "quality", ...options });
  }

  return { cwd, git, plan, write };
}

function executable(name, options = {}) {
  return {
    id: `publisher:${name}`,
    label: name,
    description: "Checks working source",
    entry: "./check.mjs",
    ...options,
  };
}

function agentic(name, options = {}) {
  return {
    id: `publisher:${name}`,
    label: name,
    description: "Reviews working source",
    mode: "agentic",
    contract: `./${name}.json`,
    pathTriggers: ["**/*.js"],
    cost: "high",
    ...options,
  };
}

function plannedUnits(units) {
  return units.map(({ check, paths, unit, hasRequiredMatch }) => [check.id, unit, paths, hasRequiredMatch]);
}

test("when a tracked filename is a space, repository checks receive the literal path", async (t) => {
  // Arrange
  const { git, plan, write } = await projectFixture(t, [executable("project")]);
  await write(" ");
  git("add", "--", " ");

  // Act
  const { units, results } = await plan({ repo: true });

  // Assert
  assert.deepEqual(results, []);
  assert.deepEqual(plannedUnits(units), [["publisher:project", "repository", [" "], false]]);
});

test("when rules share a repository, executable checks precede sorted file reviews", async (t) => {
  // Arrange
  const { git, plan, write } = await projectFixture(t, [
    agentic("a-review"),
    executable("z-selected", { pathTriggers: ["src/**/*.js"] }),
    executable("l-project"),
    executable("b-one", { pathTriggers: ["src/**/*.js"], repositoryScope: "file" }),
    executable("d-modern", { executionScope: "changed-files" }),
  ]);
  await write("src/z.js");
  await write("src/a.js");
  await write("README.md", "# Sample\n");
  git("add", "--", "src/a.js", "src/z.js", "README.md");
  await write("src/scratch.js");

  // Act
  const { target, tracked, paths, units } = await plan({ repo: true });

  // Assert

  assert.equal(target, "Repository");
  assert.equal(tracked, 3);
  assert.deepEqual(paths, ["README.md", "src/a.js", "src/z.js"]);
  assert.deepEqual(plannedUnits(units), [
    ["publisher:b-one", "file", ["src/a.js"], false],
    ["publisher:b-one", "file", ["src/z.js"], false],
    ["publisher:d-modern", "files", ["README.md", "src/a.js", "src/z.js"], false],
    ["publisher:l-project", "repository", ["README.md", "src/a.js", "src/z.js"], false],
    ["publisher:z-selected", "files", ["src/a.js", "src/z.js"], false],
    ["publisher:a-review", "file", ["src/a.js"], false],
    ["publisher:a-review", "file", ["src/z.js"], false],
  ]);
});

test("when a directory name contains brackets, only literal descendants reach compatible providers", async (t) => {
  // Arrange
  const { git, plan, write } = await projectFixture(t, [
    executable("repository", { repositoryScope: "repository", pathTriggers: ["**/*.js"] }),
    executable("ruby", { pathTriggers: ["**/*.rb"] }),
    executable("diff", { executionScope: "changed-lines", pathTriggers: ["**/*.js"] }),
    executable("scoped", { repositoryScope: "files" }),
    agentic("multi-review", { repositoryScope: "files" }),
  ]);
  await write("src[1]/line\nbreak.js");
  await write("src1/other.js");
  git("add", "--", "src[1]/line\nbreak.js", "src1/other.js");

  // Act
  const { target, paths, units, results } = await plan({ target: "src[1]" });

  // Assert

  assert.equal(target, "src[1]");
  assert.deepEqual(paths, ["src[1]/line\nbreak.js"]);
  assert.deepEqual(plannedUnits(units), [["publisher:scoped", "files", ["src[1]/line\nbreak.js"], false]]);
  assert.deepEqual(
    results.map(({ id, status, summary }) => [id, status, summary]),
    [
      ["publisher:diff", "SUPPRESSED", "Diff-only provider requires a commit comparison"],
      ["publisher:repository", "SUPPRESSED", "Repository-only provider cannot run for a directory"],
      ["publisher:ruby", "N/A", "No tracked regular files match this check in the selected scope"],
      ["publisher:multi-review", "BLOCKED", "Agentic check does not support files collection scope"],
    ],
  );
});

test("when a rule exceeds the tier, only required files bypass the limit", async (t) => {
  // Arrange
  const { git, plan, write } = await projectFixture(t, [agentic("review")]);
  await write("src/required.js");
  await write("src/optional.js");
  await write(
    "src/.omp-verifier.json",
    JSON.stringify({ requirements: [{ id: "publisher:review", path: "required.js" }] }),
  );
  git("add", "--", "src/optional.js", "src/required.js");

  // Act
  const { units, results } = await plan({ target: "src", tier: "budget" });

  // Assert

  assert.deepEqual(plannedUnits(units), [["publisher:review", "file", ["src/required.js"], true]]);
  assert.deepEqual(results, [
    {
      id: "publisher:review",
      status: "SUPPRESSED",
      summary: "Not run at the budget tier",
      matches: [{ path: "src/optional.js", trigger: "**/*.js" }],
    },
  ]);
});

test("when one match requires a repository check, no other path is reported as skipped by tier", async (t) => {
  // Arrange
  const { git, plan, write } = await projectFixture(t, [
    executable("global", { repositoryScope: "repository", cost: "high" }),
  ]);
  await write("required.js");
  await write("optional.js");
  await write(
    ".omp-verifier.json",
    JSON.stringify({ requirements: [{ id: "publisher:global", path: "required.js" }] }),
  );
  git("add", "--", "required.js", "optional.js");

  // Act
  const { units, results } = await plan({ repo: true, tier: "budget" });

  // Assert
  assert.deepEqual(plannedUnits(units), [["publisher:global", "repository", ["optional.js", "required.js"], true]]);
  assert.deepEqual(results, []);
});

test("when a suppression falls outside the triggers, repository execution still respects it", async (t) => {
  // Arrange
  const { git, plan, write } = await projectFixture(t, [
    executable("global", { repositoryScope: "repository", pathTriggers: ["**/*.js"] }),
  ]);
  await write("src/source.js");
  await write("private/internal.txt", "Unreviewed data\n");
  await write(
    "private/.omp-verifier.json",
    JSON.stringify({
      suppressions: [
        {
          id: "publisher:global",
          path: "internal.txt",
          reason: "Private input",
        },
      ],
    }),
  );
  git("add", "--", "src/source.js", "private/internal.txt");

  // Act
  const { units, results } = await plan({ repo: true, rule: "publisher:global" });

  // Assert
  assert.deepEqual(units, []);
  assert.deepEqual(
    results.map(({ id, status, summary }) => [id, status, summary]),
    [["publisher:global", "BLOCKED", "Repository-only provider cannot honor path suppressions"]],
  );
});

test("when a required provider is missing, selecting it reports a blocker", async (t) => {
  // Arrange
  const { git, plan, write } = await projectFixture(t, [executable("installed")]);
  await write("source.js");
  await write(".omp-verifier.json", JSON.stringify({ requirements: [{ id: "publisher:missing", path: "source.js" }] }));
  git("add", "--", "source.js");

  // Act
  const { units, results } = await plan({ repo: true, rule: "publisher:missing" });

  // Assert
  assert.deepEqual(units, []);
  assert.deepEqual(results, [
    {
      id: "publisher:missing",
      status: "BLOCKED",
      summary: "Required verification provider is not installed",
      evidence: "Declared requirement applies to source.js; no installed manifest provides publisher:missing.",
      matches: [{ path: "source.js", trigger: "source.js" }],
    },
  ]);
});

test("when a collection scope is invalid, discovery rejects the manifest", async (t) => {
  // Arrange
  const { git, plan, write } = await projectFixture(t, [executable("invalid", { repositoryScope: "all" })]);
  await write("source.js");
  git("add", "--", "source.js");

  // Act
  const { units, results } = await plan({ repo: true, rule: "publisher:invalid" });

  // Assert
  assert.deepEqual(units, []);
  assert.deepEqual(results, [
    {
      id: "publisher:invalid",
      status: "BLOCKED",
      summary: "Invalid plugin verification manifest",
      evidence: 'repositoryScope must be "file", "files", "repository", or "diff"',
    },
  ]);
});

test("when tracked files are missing or unsafe, planning distinguishes blockers from skipped links", async (t) => {
  // Arrange
  const { cwd, git, plan, write } = await projectFixture(t, [
    executable("scoped", { executionScope: "changed-files" }),
    executable("whole-repository"),
  ]);
  await write("keep.js");
  await write("missing.js");
  await write("src/escaped.js");
  await symlink("keep.js", join(cwd, "link.js"));
  git("add", "--", "keep.js", "missing.js", "src/escaped.js", "link.js");
  git("update-index", "--add", "--cacheinfo", "160000,0000000000000000000000000000000000000001,vendor");
  await rm(join(cwd, "missing.js"));
  await rename(join(cwd, "src"), join(cwd, "..", "outside"));
  await symlink("../outside", join(cwd, "src"));

  // Act
  const { tracked, paths, results, units } = await plan({ repo: true });

  // Assert

  assert.equal(tracked, 5);
  assert.deepEqual(paths, ["keep.js"]);
  assert.deepEqual(results[1].matches, [{ path: "missing.js" }]);
  assert.deepEqual(results.at(-1).matches, [{ path: "keep.js" }]);
  assert.deepEqual(plannedUnits(units), [["publisher:scoped", "files", ["keep.js"], false]]);
  assert.deepEqual(
    results.map(({ status, summary }) => [status, summary]),
    [
      ["N/A", "Skipped tracked symbolic link"],
      ["BLOCKED", "Tracked file is missing from the working tree"],
      ["BLOCKED", "Tracked path is not a regular working file without symbolic links"],
      ["N/A", "Skipped tracked submodule"],
      ["BLOCKED", "Repository-only provider requires a complete tracked file inventory"],
    ],
  );
});

test("when a target is not a collection, the ordinary run selector retains ownership", async (t) => {
  // Arrange
  const { plan, write } = await projectFixture(t, []);
  await write("source.js");

  // Act and Assert
  assert.equal(await plan({}), undefined);
  assert.equal(await plan({ target: "source.js" }), undefined);
  assert.equal(await plan({ target: "latest" }), undefined);
  assert.equal(await plan({ target: "1234abcd" }), undefined);
  assert.equal(await plan({ target: { commit: "1234abcd" } }), undefined);
  await assert.rejects(plan({ repo: true, target: "source.js" }), /either --repo or a run target/);
});
