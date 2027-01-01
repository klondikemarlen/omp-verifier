import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cliPath = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));

async function writeVerificationTarget(root) {
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  const target = "fixture.js";
  await writeFile(join(root, target), "export const fixture = true;\n");
  return target;
}

function runVerifier(root, ...args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PI_CODING_AGENT_DIR: join(root, "agent") },
  });
}

async function collectionFixture(t, entry, repositoryScope = "file") {
  const root = await mkdtemp(join(tmpdir(), "verifier-collection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeVerificationTarget(root);
  const provider = join(root, "plugins", "node_modules", "publisher");
  await mkdir(provider, { recursive: true });
  await writeFile(
    join(root, "plugins", "package.json"),
    JSON.stringify({ name: "omp-plugins", dependencies: { publisher: "1.0.0" } }),
  );
  const check = {
    id: "publisher:source",
    label: "Source",
    description: "Inspect a tracked source file",
    entry: "./source.mjs",
    repositoryScope,
    pathTriggers: ["**/*.js"],
  };
  await writeFile(
    join(provider, "package.json"),
    JSON.stringify({
      name: "publisher",
      omp: { extensions: ["./index.js"], verifications: [check] },
    }),
  );
  await writeFile(join(provider, "source.mjs"), entry);
  await mkdir(join(root, "lib"));
  for (const name of ["a", "b", "c", "d"]) {
    await writeFile(join(root, "lib", `${name}.js`), "PASS");
  }
  execFileSync("git", ["add", "fixture.js", "lib"], { cwd: root });
  return root;
}

test("when a directory has mixed outcomes, every tracked working file keeps its own result", async (t) => {
  // Arrange
  const root = await collectionFixture(
    t,
    `
    import { readFileSync } from "node:fs";
    const [path] = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
    const status = readFileSync(path, "utf8");
    console.log(JSON.stringify({status, summary: path}));
  `,
  );
  await writeFile(join(root, "lib", "a.js"), "FAIL");
  await writeFile(join(root, "lib", "b.js"), "BLOCKED");
  await writeFile(join(root, "lib", "c.js"), "N/A");
  await writeFile(join(root, "lib", "untracked.js"), "FAIL");

  // Act
  const result = runVerifier(root, "run", "lib/", "--rule=publisher:source");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).map((row) => [row.collection.paths, row.status]),
    [
      [["lib/a.js"], "FAIL"],
      [["lib/b.js"], "BLOCKED"],
      [["lib/c.js"], "N/A"],
      [["lib/d.js"], "PASS"],
    ],
  );
});

test("when the selected directory vanishes, the report identifies the lost target and withdraws passes", async (t) => {
  // Arrange
  const root = await collectionFixture(
    t,
    `
    import { renameSync } from "node:fs";
    const [path] = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
    if (path === "lib/d.js") renameSync("lib", "moved");
    console.log(JSON.stringify({status: "PASS", summary: path}));
  `,
  );

  // Act
  const result = runVerifier(root, "run", "lib");

  // Assert
  const rows = JSON.parse(result.stdout);
  const blocker = rows.pop();
  assert.equal(result.status, 1);
  assert.equal(blocker.status, "BLOCKED");
  assert.match(blocker.evidence, /directory is no longer available: lib/);
  assert.match(blocker.nextCheck, /rerun/);
  assert.deepEqual(
    rows.map((row) => row.status),
    Array(4).fill("SUPERSEDED"),
  );
});

test("when a file set exceeds the transport budget by one byte, no partial check runs", async (t) => {
  // Arrange
  const root = await collectionFixture(
    t,
    `
    const input = process.env.OMP_VERIFIER_CHANGED_PATHS;
    console.log(JSON.stringify({status: "PASS", summary: JSON.parse(input).length + " paths in " + Buffer.byteLength(input) + " bytes"}));
  `,
    "files",
  );
  await mkdir(join(root, "set"));
  // Each 125-byte path takes 128 bytes including quotes and separator, plus one byte for the array.
  const name = (n, length) => `set/${String(n).padStart(length - 7, "0")}.js`;
  for (let i = 0; i < 512; i++) await writeFile(join(root, name(i, i === 0 ? 124 : 125)), "value");
  const stage = () => execFileSync("git", ["add", "--", "set"], { cwd: root });
  stage();

  // Act
  const exact = runVerifier(root, "run", "set");
  await rename(join(root, name(0, 124)), join(root, name(0, 125)));
  stage();
  const over = runVerifier(root, "run", "set");

  // Assert
  assert.equal(JSON.parse(exact.stdout)[0].summary, "512 paths in 65536 bytes");
  assert.equal(over.status, 1);
  const [blocker] = JSON.parse(over.stdout);
  assert.equal(blocker.status, "BLOCKED");
  assert.match(blocker.evidence, /512 selected files exceed the 65536 byte path budget/);
});

test("when a tracked file disappears during a run, finalization names the missing path", async (t) => {
  // Arrange
  const root = await collectionFixture(
    t,
    `
    import { unlinkSync } from "node:fs";
    const [path] = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
    if (path === "lib/d.js") unlinkSync("lib/a.js");
    console.log(JSON.stringify({status: "PASS", summary: path}));
  `,
  );

  // Act
  const result = runVerifier(root, "run", "lib");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const rows = JSON.parse(result.stdout);
  assert.ok(rows.every((row) => row.status !== "PASS"));
  const blocker = rows.find((row) => row.status === "BLOCKED");
  assert.match(blocker.summary, /missing/);
  assert.equal(blocker.evidence, '"lib/a.js"');
  assert.deepEqual(blocker.collection.paths, ["lib/a.js"]);
  assert.match(blocker.nextCheck, /rerun/);
});

test("when the initial Git index is unreadable, repository verification reports how to recover", async (t) => {
  // Arrange
  const root = await collectionFixture(t, "process.exit(1)");
  await writeFile(join(root, ".git/index"), "invalid index");

  // Act
  const result = runVerifier(root, "run", "--repo");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const [blocker] = JSON.parse(result.stdout);
  assert.equal(blocker.status, "BLOCKED");
  assert.match(blocker.evidence, /index/i);
  assert.match(blocker.nextCheck, /Git index and rerun/);
});

test("when the Git index becomes unreadable, the report withdraws passes and explains recovery", async (t) => {
  // Arrange
  const root = await collectionFixture(
    t,
    `
    import { writeFileSync } from "node:fs";
    const [path] = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
    if (path === "lib/d.js") writeFileSync(".git/index", "invalid index");
    console.log(JSON.stringify({status: "PASS", summary: path}));
  `,
  );

  // Act
  const result = runVerifier(root, "run", "lib", "--rule=publisher:source");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const rows = JSON.parse(result.stdout);
  const blocker = rows.pop();
  assert.equal(blocker.status, "BLOCKED");
  assert.match(blocker.summary, /tracked inventory/);
  assert.match(blocker.nextCheck, /rerun/);
  assert.deepEqual(
    rows.map((row) => row.status),
    Array(4).fill("SUPERSEDED"),
  );
});

test("when a later file invalidates a repository pass, the report withdraws that file's verdict", async (t) => {
  // Arrange
  const root = await collectionFixture(
    t,
    `
    import { writeFileSync } from "node:fs";
    const [path] = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
    if (path === "lib/d.js") writeFileSync("lib/a.js", "changed");
    console.log(JSON.stringify({status: "PASS", summary: path}));
  `,
  );

  // Act
  const result = runVerifier(root, "run", "--repo", "--failures-only");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout).map((row) => [row.collection.paths, row.status]),
    [[["lib/a.js"], "SUPERSEDED"]],
  );
});

test("when one named check applies, CLI verification excludes an unrelated failing check", async () => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-named-cli-"));
  const packageDirectory = join(root, "plugins", "node_modules", "publisher");

  try {
    const target = await writeVerificationTarget(root);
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
              id: "publisher:selected",
              label: "Selected",
              description: "The applicable manual check",
              entry: "./selected.mjs",
            },
            {
              id: "publisher:unrelated",
              label: "Unrelated",
              description: "An unrelated manual check",
              entry: "./unrelated.mjs",
            },
          ],
        },
      }),
    );
    await writeFile(
      join(packageDirectory, "selected.mjs"),
      'process.stdout.write(JSON.stringify({ status: "PASS", summary: "Selected Gold met", evidence: "selected command executed" }));\n',
    );
    await writeFile(
      join(packageDirectory, "unrelated.mjs"),
      'process.stdout.write(JSON.stringify({ status: "FAIL", summary: "Unrelated violation" })); process.exitCode = 1;\n',
    );

    // Act
    const result = runVerifier(root, "run", target, "--rule", "publisher:selected");

    // Assert
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      JSON.parse(result.stdout).map(({ id, status, summary, evidence, scope }) => ({
        id,
        status,
        summary,
        evidence,
        paths: scope.changedPaths,
      })),
      [
        {
          id: "publisher:selected",
          status: "PASS",
          summary: "Selected Gold met",
          evidence: "selected command executed",
          paths: [target],
        },
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("when a named CLI check is unavailable, blocks instead of claiming verification passed", async () => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-unknown-cli-"));

  try {
    const target = await writeVerificationTarget(root);

    // Act
    const result = runVerifier(root, "run", target, "--rule", "publisher:missing");

    // Assert
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [
      {
        id: "publisher:missing",
        status: "BLOCKED",
        summary: "Verification check is not installed",
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("when a check exits nonzero with BLOCKED, preserves its prerequisite details", async () => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-blocked-exit-"));
  const packageDirectory = join(root, "plugins", "node_modules", "publisher");

  try {
    const target = await writeVerificationTarget(root);
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(
      join(packageDirectory, "package.json"),
      JSON.stringify({
        name: "publisher",
        omp: {
          extensions: ["./index.js"],
          verifications: [
            {
              id: "publisher:blocked",
              label: "Blocked",
              description: "An unavailable comparison base",
              entry: "./blocked.mjs",
            },
          ],
        },
      }),
    );
    await writeFile(
      join(packageDirectory, "blocked.mjs"),
      `
process.stdout.write(JSON.stringify({
  status: "BLOCKED",
  summary: "Changed files could not be inspected.",
  evidence: "The requested comparison base is unavailable.",
  nextCheck: "Fetch the comparison base and rerun the check."
}));
process.exitCode = 1;
`,
    );

    // Act
    const result = runVerifier(root, "run", target, "--rule", "publisher:blocked");

    // Assert
    assert.equal(result.status, 1);
    assert.deepEqual(
      JSON.parse(result.stdout).map(({ id, status, summary, evidence, nextCheck }) => ({
        id,
        status,
        summary,
        evidence,
        nextCheck,
      })),
      [
        {
          id: "publisher:blocked",
          status: "BLOCKED",
          summary: "Changed files could not be inspected.",
          evidence: "The requested comparison base is unavailable.",
          nextCheck: "Fetch the comparison base and rerun the check.",
        },
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("when a provider reports ERROR, preserves its recovery instructions without exposing a violation", async (t) => {
  // Arrange
  const root = await collectionFixture(
    t,
    `
    console.log(JSON.stringify({
      status: "ERROR",
      summary: "Capture failed",
      nextCheck: "Retry the reader",
      findings: [{ path: "lib/a.js", line: 1, summary: "Unverified source violation" }],
    }));
    process.exitCode = 1;
  `,
  );

  // Act
  const result = runVerifier(root, "run", "lib/a.js", "--rule=publisher:source", "--failures-only");

  // Assert
  assert.equal(result.status, 1, result.stderr);
  const [row] = JSON.parse(result.stdout);
  assert.equal(row.status, "ERROR");
  assert.equal(row.summary, "Capture failed");
  assert.equal(row.nextCheck, "Retry the reader");
  assert.equal(row.findings, undefined);
});

test("when a check reports PASS but exits nonzero, reports an execution error", async () => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-contradictory-exit-"));
  const packageDirectory = join(root, "plugins", "node_modules", "publisher");

  try {
    const target = await writeVerificationTarget(root);
    await mkdir(packageDirectory, { recursive: true });
    await writeFile(
      join(packageDirectory, "package.json"),
      JSON.stringify({
        name: "publisher",
        omp: {
          extensions: ["./index.js"],
          verifications: [
            {
              id: "publisher:contradictory",
              label: "Contradictory",
              description: "A failed process claiming PASS",
              entry: "./contradictory.mjs",
            },
          ],
        },
      }),
    );
    await writeFile(
      join(packageDirectory, "contradictory.mjs"),
      'process.stdout.write(JSON.stringify({ status: "PASS", summary: "No violation reported" })); process.exitCode = 1;\n',
    );

    // Act
    const result = runVerifier(root, "run", target, "--rule", "publisher:contradictory");

    // Assert
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout)[0].status, "ERROR");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("when run receives a positional check ID, CLI rejects it and points to --rule", async (t) => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-positional-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeVerificationTarget(root);

  // Act
  const result = runVerifier(root, "run", "publisher:selected");

  // Assert
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /use --rule=.*instead of a positional check ID/i);
});

test("when verify is used as a top-level command, CLI rejects the removed command", async (t) => {
  // Arrange
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-legacy-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeVerificationTarget(root);

  // Act
  const result = runVerifier(root, "verify", "publisher:selected");

  // Assert
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /unknown command 'verify'/i);
});
