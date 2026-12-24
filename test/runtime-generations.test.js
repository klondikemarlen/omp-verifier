import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import { promisify } from "node:util";

import { activeGeneration, generationDirectory, withRuntimeLock } from "#root/bin/runtime/generation-store.mjs";

import { acquireFileLease } from "#root/bin/runtime/storage-lock.mjs";
import verifierPlugin from "#root/omp-plugin/index.js";
import {
  activateGeneration,
  installRuntime,
  prepareGeneration,
  runtimePaths,
} from "#root/omp-plugin/runtime-generations.js";

const execute = promisify(execFile);

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}

async function provider(root, version, verificationDependencies) {
  const packages = join(root, "plugins", "node_modules");
  const directory = join(packages, "probe-provider");
  await writeJson(join(directory, "package.json"), {
    name: "probe-provider",
    version,
    type: "module",
    main: "./index.js",
    dependencies: {
      "probe-dependency": version,
      "probe-unused": version,
    },
    optionalDependencies: {
      "probe-optional": version,
    },
    omp: {
      extensions: ["./index.js"],
      verificationDependencies,
      verifications: [
        {
          id: "probe:version",
          label: "Version",
          description: "Read the pinned executable dependency after a controlled wait",
          entry: "./version.mjs",
        },
        {
          id: "probe:semantic",
          label: "Positive value",
          description: "Review the supplied value standard",
          mode: "agentic",
          contract: "./contract.json",
        },
      ],
    },
  });
  await writeFile(join(directory, "runtime-dependency.txt"), "probe-dependency\n");
  await writeFile(
    join(directory, "index.js"),
    `import { readFile } from 'node:fs/promises';
export async function capturedVersion() {
  const dependencyName = (await readFile(new URL('./runtime-dependency.txt', import.meta.url), 'utf8')).trim();
  const { version } = await import(dependencyName);
  return version;
}
`,
  );
  await writeFile(
    join(directory, "version.mjs"),
    `import { access, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { capturedVersion } from './index.js';
if (process.env.PROBE_GATE) {
  await writeFile(process.env.PROBE_READY, 'ready');
  for (;;) {
    try { await access(process.env.PROBE_GATE); break; }
    catch { await setTimeout(10); }
  }
}
const version = await capturedVersion();
process.stdout.write(JSON.stringify({
  status: 'PASS',
  summary: version,
}));
`,
  );
  await writeFile(join(directory, "standard.md"), "# Value\nThe exported value must be positive.\n");
  await writeJson(join(directory, "contract.json"), {
    version: 1,
    standardId: "probe:semantic",
    source: "./standard.md",
    gold: "The exported value is positive",
    requiredContext: ["changed-code"],
    rubric: [
      {
        id: "positive",
        question: "Is the value positive?",
      },
    ],
  });
  const dependency = join(packages, "probe-dependency");
  await writeJson(join(dependency, "package.json"), {
    name: "probe-dependency",
    version,
    type: "module",
    main: "./index.js",
    peerDependencies: {
      "probe-transitive": version,
    },
  });
  await writeFile(join(dependency, "index.js"), "export { version } from 'probe-transitive';\n");

  const transitive = join(packages, "probe-transitive");
  await writeJson(join(transitive, "package.json"), {
    name: "probe-transitive",
    version,
    type: "module",
    main: "./index.js",
  });
  await writeFile(join(transitive, "index.js"), `export const version = ${JSON.stringify(version)};\n`);

  const unused = join(packages, "probe-unused");
  await writeJson(join(unused, "package.json"), {
    name: "probe-unused",
    version,
    peerDependencies: {
      "probe-provider": version,
    },
  });

  return directory;
}

async function fixture(context, { verificationDependencies, agentDirectoryName = "agent" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omp-generations-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, agentDirectoryName);
  const project = join(root, "project");
  await mkdir(join(project, "src"), { recursive: true });
  const gitOptions = {
    cwd: project,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  };
  execFileSync("git", ["init", "--quiet"], gitOptions);
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Verifier Test",
      "-c",
      "user.email=verifier@example.com",
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      "Initial source",
    ],
    gitOptions,
  );
  await writeFile(join(project, "src", "value.js"), "export const value = 1;\n");
  const providerPath = await provider(root, "1.0.0", verificationDependencies);
  const initial = await installRuntime(agentDir);
  const paths = runtimePaths(agentDir);
  async function cli(args, extraEnvironment = {}) {
    const environment = {
      ...process.env,
      TMPDIR: root,
      ...extraEnvironment,
    };
    const result = await execute(process.execPath, [paths.launcher, ...args], {
      cwd: project,
      env: environment,
      timeout: 30_000,
      maxBuffer: 2_000_000,
    });
    return result.stdout;
  }

  async function runVersionCheck(environment) {
    const output = await cli(["run", "src/value.js", "--rule", "probe:version"], environment);
    return JSON.parse(output);
  }

  async function prepareReview() {
    const output = await cli(["run", "--rule", "probe:semantic", "--tier", "quality", "--max-source-bytes", "16000"]);
    return JSON.parse(output);
  }

  async function replacement() {
    await rm(join(root, "plugins"), {
      recursive: true,
    });
    await provider(root, "2.0.0", verificationDependencies);
    return prepareGeneration({
      agentDir,
    });
  }
  return {
    root,
    agentDir,
    project,
    providerPath,
    paths,
    initial,
    cli,
    runVersionCheck,
    prepareReview,
    replacement,
  };
}

async function ready(path) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await readFile(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT" || Date.now() >= deadline) throw error;
      await setTimeout(10);
    }
  }
}

test("when a provider is reinstalled during two checks, both retain their original dynamic dependencies", async (context) => {
  // Arrange
  const current = await fixture(context, {
    verificationDependencies: ["probe-dependency"],
  });
  const gate = join(current.root, "continue");
  const firstReady = join(current.root, "first-ready");
  const secondReady = join(current.root, "second-ready");
  const first = current.runVersionCheck({
    PROBE_GATE: gate,
    PROBE_READY: firstReady,
  });
  const second = current.runVersionCheck({
    PROBE_GATE: gate,
    PROBE_READY: secondReady,
  });
  await Promise.all([ready(firstReady), ready(secondReady)]);

  // Act
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, { agentDir: current.agentDir });
  await rm(join(current.root, "plugins"), { recursive: true });
  await writeFile(gate, "continue");
  const results = await Promise.all([first, second]);
  const versions = results.map(([result]) => result.summary);

  // Assert
  assert.deepEqual(versions, ["1.0.0", "1.0.0"]);
});

test("when a provider is reinstalled, its checks use only the selected dependency graph", async (context) => {
  // Arrange
  const current = await fixture(context, {
    verificationDependencies: ["probe-dependency", "probe-optional"],
  });
  await current.runVersionCheck();
  const candidate = await current.replacement();

  // Act
  await activateGeneration(candidate.id, {
    agentDir: current.agentDir,
  });
  await rm(join(current.root, "plugins"), {
    recursive: true,
  });
  const results = await current.runVersionCheck();
  const directory = generationDirectory(current.paths.root, candidate.id);
  const dependencies = join(directory, "node_modules", "probe-provider", "node_modules");
  const snapshots = join(directory, "packages");
  const packageIds = await readdir(snapshots);
  const capturedPackages = await Promise.all(
    packageIds.map(async (id) => {
      const contents = await readFile(join(snapshots, id, "package.json"), "utf8");
      return JSON.parse(contents).name;
    }),
  );

  // Assert
  assert.equal(results[0].summary, "2.0.0");
  assert.equal(results[0].generation.id, candidate.id);
  assert.equal(capturedPackages.includes("probe-unused"), false);
  await assert.rejects(lstat(join(dependencies, "probe-optional")), {
    code: "ENOENT",
  });
});

test("when a provider omits dependency selection, its unused runtime dependency is still captured", async (context) => {
  // Arrange
  const current = await fixture(context);

  const directory = generationDirectory(current.paths.root, current.initial.id);
  const unusedManifest = join(
    directory,
    "node_modules",
    "probe-provider",
    "node_modules",
    "probe-unused",
    "package.json",
  );
  // Act
  const manifest = JSON.parse(await readFile(unusedManifest, "utf8"));

  // Assert
  assert.equal(manifest.name, "probe-unused");
});

test("when an opted-in provider is also a dependency, its consumer can use the full dependency graph", async (context) => {
  // Arrange
  const current = await fixture(context, {
    verificationDependencies: [],
  });
  const plugins = join(current.root, "plugins");
  const consumer = join(plugins, "node_modules", "probe-consumer");
  await writeJson(join(consumer, "package.json"), {
    name: "probe-consumer",
    version: "1.0.0",
    type: "module",
    peerDependencies: {
      "probe-provider": "1.0.0",
    },
    omp: {
      extensions: ["./index.mjs"],
      verificationDependencies: ["probe-provider"],
      verifications: [
        {
          id: "probe:consumer",
          label: "Consumer version",
          description: "Read a version through another provider's runtime dependencies",
          entry: "./index.mjs",
        },
      ],
    },
  });
  await writeFile(
    join(consumer, "index.mjs"),
    `import { capturedVersion } from 'probe-provider';
const version = await capturedVersion();
process.stdout.write(JSON.stringify({
  status: 'PASS',
  summary: version,
}));
`,
  );
  await writeJson(join(plugins, "package.json"), {
    name: "omp-plugins",
    dependencies: {
      "probe-provider": "1.0.0",
      "probe-consumer": "1.0.0",
    },
  });

  // Act
  const candidate = await prepareGeneration({
    agentDir: current.agentDir,
  });
  await activateGeneration(candidate.id, {
    agentDir: current.agentDir,
  });
  await rm(plugins, {
    recursive: true,
  });
  const results = JSON.parse(await current.cli(["run", "src/value.js", "--rule", "probe:consumer"]));

  // Assert
  const initialDirectory = generationDirectory(current.paths.root, current.initial.id);
  await assert.rejects(
    lstat(join(initialDirectory, "node_modules", "probe-provider", "node_modules", "probe-dependency")),
    {
      code: "ENOENT",
    },
  );
  assert.equal(results[0].summary, "1.0.0");

  const candidateDirectory = generationDirectory(current.paths.root, candidate.id);
  const consumerProvider = join(candidateDirectory, "node_modules", "probe-consumer", "node_modules", "probe-provider");
  const cyclicProvider = join(consumerProvider, "node_modules", "probe-unused", "node_modules", "probe-provider");
  const cyclicManifest = JSON.parse(await readFile(join(cyclicProvider, "package.json"), "utf8"));
  assert.equal(cyclicManifest.name, "probe-provider");
});

test("when provider dependency selection is invalid, generation preparation rejects it", async (context) => {
  // Arrange
  const current = await fixture(context);
  const manifestPath = join(current.providerPath, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const invalidDeclarations = [
    "probe-dependency",
    [null],
    ["probe-dependency", "probe-dependency"],
    ["probe-transitive"],
  ];

  for (const declaration of invalidDeclarations) {
    await context.test(JSON.stringify(declaration), async () => {
      // Act
      manifest.omp.verificationDependencies = declaration;
      await writeJson(manifestPath, manifest);

      // Assert
      await assert.rejects(
        prepareGeneration({
          agentDir: current.agentDir,
        }),
        /verificationDependencies/,
      );
    });
  }
});

test("when semantic command help is requested, the launcher does not require a review identity", async (context) => {
  // Arrange
  const current = await fixture(context);

  // Act / Assert
  for (const command of ["review", "evaluate", "diagnostics"]) {
    for (const flag of ["--help", "-h"]) {
      const output = await current.cli([command, flag]);
      assert.match(output, new RegExp(`Usage: omp-verifier ${command}`));
    }
  }
});

test("when inspecting one retained request, status shows readable diagnostics from current and older coordinators", async (t) => {
  // Arrange
  const current = await fixture(t, { agentDirectoryName: "agent  profile" });
  const [prepared] = await current.prepareReview();
  const { requestId, path: requestPath } = prepared.reviewRequest;
  let verifierCommand;
  await verifierPlugin({
    pi: { getAgentDir: () => current.agentDir },
    setLabel() {},
    on() {},
    registerCommand(name, command) {
      if (name === "verifier") verifierCommand = command;
    },
    registerMessageRenderer() {},
  });
  async function showRequestStatus(request) {
    let output;
    await verifierCommand.handler(`status ${request}`, {
      cwd: current.project,
      hasUI: true,
      ui: {
        notify(message) {
          output = message;
        },
      },
    });
    return output;
  }

  // Act / Assert
  const modernStatus = await showRequestStatus(requestId);
  assert.match(modernStatus, /^Positive value — PENDING \(probe:semantic\)/);
  assert.match(modernStatus, /No retained verdict; freshness not checked/);
  assert.equal(await showRequestStatus(requestPath), modernStatus);

  // Reproduce the old generation's JSON response while retaining the real request lookup.
  const coordinatorDirectory = join(
    generationDirectory(current.paths.root, current.initial.id),
    "node_modules",
    "omp-verifier",
    "bin",
  );
  const coordinator = join(coordinatorDirectory, "omp-verifier.js");
  await copyFile(coordinator, join(coordinatorDirectory, "retained-cli.js"));
  await writeFile(
    coordinator,
    `
    if (process.argv[2] === "diagnostics") process.argv[5] = "json";
    await import("./retained-cli.js");
  `,
  );

  const legacyStatus = await showRequestStatus(requestPath);
  assert.match(legacyStatus, /^Semantic — PENDING \(probe:semantic\)/);
  assert.match(legacyStatus, /No retained verdict; freshness not checked/);
  assert.ok(legacyStatus.includes(`Current request: ${requestId}`));
});

test("when installation refreshes an obsolete launcher, command help works without replacing its active generation", async (context) => {
  // Arrange
  const current = await fixture(context);
  await writeFile(current.paths.launcher, "process.exit(42);\n");

  // Act
  const installed = await installRuntime(current.agentDir);
  const output = await current.cli(["review", "--help"]);

  // Assert
  assert.match(output, /Usage: omp-verifier review/);
  assert.equal(installed.id, current.initial.id);
});

test("when a review handle is shortened between pages, retrying the exact footer advances the original request", async (context) => {
  // Arrange
  const current = await fixture(context);
  for (const name of ["first", "second", "third"]) {
    const source = `${"// Additional review evidence.\n".repeat(450)}export const ${name} = 1;\n`;
    await writeFile(join(current.project, "src", `${name}.js`), source);
  }
  const prepared = await current.prepareReview();
  const { path, requestId } = prepared[0].reviewRequest;
  const firstPage = await current.cli(["review", path, "--reporter", "text"]);
  const nextCommand = firstPage.match(/^Next command: (.+)$/m)[1];
  const before = JSON.parse(await current.cli(["diagnostics", path]));
  const shortenedPath = join(current.paths.root, "reviews", requestId.slice(0, 12));
  const shortenedFilename = path.slice(0, -10);
  const replacement = await current.replacement();
  await activateGeneration(replacement.id, {
    agentDir: current.agentDir,
  });

  // Act
  const invalidCommands = [
    ["review", shortenedPath, "--reporter", "text", "--page", "1"],
    ["evaluate", shortenedPath, "--assessment", "{}"],
    ["diagnostics", shortenedPath],
    ["review", shortenedFilename, "--reporter", "text", "--page", "1"],
    ["evaluate", shortenedFilename, "--assessment", "{}"],
    ["diagnostics", shortenedFilename],
    ["diagnostics", requestId.slice(0, 12)],
    ["diagnostics", `A${requestId.slice(1)}`],
    ["diagnostics", `${requestId}\n`],
    ["diagnostics", `${requestId[0] === "0" ? "1" : "0"}${requestId.slice(1)}`],
  ];
  const failures = await Promise.allSettled(invalidCommands.map((args) => current.cli(args)));

  const afterInvalidCommands = JSON.parse(await current.cli(["diagnostics", path]));

  const retried = await execute("/bin/sh", ["-c", nextCommand], {
    cwd: current.project,
    timeout: 30_000,
  });
  const afterRetry = JSON.parse(await current.cli(["diagnostics", path]));

  const [renewed] = JSON.parse(await current.cli(["review", path, "--max-context-paths", "31"]));
  const renewedDiagnostics = JSON.parse(await current.cli(["diagnostics", renewed.reviewRequest.path]));

  // Assert
  assert.equal(before.status, "PENDING");
  assert.equal(before.currentId, requestId);
  assert.equal(before.progress.nextPage, 1);
  for (const failure of failures) {
    assert.equal(failure.status, "rejected");
    assert.equal(failure.reason.code, 2);
    assert.equal(failure.reason.stdout, "");
    assert.doesNotMatch(failure.reason.stderr, /BLOCKED verifier:generation/);
    assert.match(failure.reason.stderr, /retry\b.*\bexact\b.*\bcommand\b/i);
  }
  assert.equal(afterInvalidCommands.currentId, requestId);
  assert.equal(afterInvalidCommands.status, before.status);
  assert.deepEqual(afterInvalidCommands.progress, before.progress);
  assert.match(retried.stdout, /^Page index: 1 of /m);
  assert.ok(retried.stdout.includes(`Request ID: ${requestId}\n`));
  assert.equal(afterRetry.currentId, requestId);
  assert.equal(afterRetry.lineage.current.runtimeGenerationId, current.initial.id);
  assert.equal(afterRetry.progress.uniquePages, 2);
  assert.equal(renewedDiagnostics.lineage.current.runtimeGenerationId, current.initial.id);
  assert.equal(renewedDiagnostics.lineage.predecessors[0].runtimeGenerationId, current.initial.id);
  assert.equal(renewedDiagnostics.lineage.predecessors[0].packets[0].uniquePages, 2);
});

test("when a complete request belongs to another runtime, its own launcher can still read it", async (context) => {
  // Arrange
  const current = await fixture(context);
  const prepared = await current.prepareReview();
  const { path, requestId } = prepared[0].reviewRequest;
  const otherAgentDir = join(current.root, "other-agent");
  await installRuntime(otherAgentDir);
  const otherPaths = runtimePaths(otherAgentDir);

  // Act
  const foreignFailure = await execute(process.execPath, [otherPaths.launcher, "review", path], {
    cwd: current.project,
    timeout: 30_000,
  }).catch((error) => error);
  const reported = JSON.parse(await current.cli(["review", path]))[0];

  // Assert
  assert.equal(foreignFailure.code, 1);
  assert.match(foreignFailure.stderr, /^BLOCKED verifier:generation$/m);
  assert.match(foreignFailure.stderr, /original (?:coordinator|runtime)/i);
  assert.equal(reported.status, "PENDING");
  assert.equal(reported.reviewRequest.requestId, requestId);
});

test("when the generation for a complete request is missing, the launcher reports a generation blocker", async (context) => {
  // Arrange
  const current = await fixture(context);
  const prepared = await current.prepareReview();
  const { path } = prepared[0].reviewRequest;
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, {
    agentDir: current.agentDir,
  });
  await rm(generationDirectory(current.paths.root, current.initial.id), {
    recursive: true,
  });

  // Act
  const failure = await current.cli(["review", path]).catch((error) => error);

  // Assert
  assert.equal(failure.code, 1);
  assert.equal(failure.stdout, "");
  assert.match(failure.stderr, /^BLOCKED verifier:generation$/m);
});

test("when a retained generation's checkout cache is a symlink, it is ignored during UUID lookup", async (context) => {
  // Arrange
  const current = await fixture(context);
  const [prepared] = await current.prepareReview();
  const { path, requestId } = prepared.reviewRequest;
  const checkoutCache = dirname(dirname(path));
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, {
    agentDir: current.agentDir,
  });
  const replacementReviews = join(current.paths.root, "reviews", candidate.id);
  await mkdir(replacementReviews, {
    recursive: true,
  });
  await symlink(checkoutCache, join(replacementReviews, basename(checkoutCache)));

  // Act
  const diagnostics = JSON.parse(await current.cli(["diagnostics", requestId]));

  // Assert
  assert.equal(diagnostics.status, "PENDING");
  assert.equal(diagnostics.currentId, requestId);
});

test("when two retained generations contain the exact request UUID, the launcher rejects ambiguity", async (context) => {
  // Arrange
  const current = await fixture(context);
  const [original] = await current.prepareReview();
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, {
    agentDir: current.agentDir,
  });
  const [replacement] = await current.prepareReview();
  const { path, requestId } = original.reviewRequest;
  await copyFile(path, join(dirname(replacement.reviewRequest.path), basename(path)));

  // Act / Assert
  await assert.rejects(current.cli(["diagnostics", requestId]), {
    code: 2,
    stderr: /Ambiguous review request UUID in this checkout/,
    stdout: "",
  });
});

test("when another checkout uses a valid request ID, the launcher does not open the original review", async (context) => {
  // Arrange
  const current = await fixture(context);
  const otherProject = join(current.root, "other-project");
  execFileSync("git", ["init", "-q", otherProject]);
  const [prepared] = await current.prepareReview();
  const { requestId } = prepared.reviewRequest;

  // Act / Assert
  await assert.rejects(
    execute(process.execPath, [current.paths.launcher, "diagnostics", requestId], {
      cwd: otherProject,
      timeout: 30_000,
    }),
    {
      code: 2,
      stderr: /No exact review request UUID found in this checkout/,
      stdout: "",
    },
  );
});

test("when a one-shot reviewer is bound to a request, it must keep using the handed-off path", async (context) => {
  // Arrange
  const current = await fixture(context);
  const [original] = await current.prepareReview();
  const [replacement] = await current.prepareReview();
  const environment = {
    OMP_VERIFIER_ONE_SHOT_REQUEST: replacement.reviewRequest.path,
    OMP_VERIFIER_REQUEST_ID_ARGUMENT: "1",
  };

  // Act / Assert
  await assert.rejects(current.cli(["review", replacement.reviewRequest.requestId], environment), {
    code: 2,
    stderr: /Invalid review request path or UUID/,
  });
  await assert.rejects(current.cli(["review", original.reviewRequest.path], environment), {
    code: 2,
    stderr: /Fresh reviewer may only inspect or evaluate its handed-off request/,
  });
  const page = await current.cli(["review", replacement.reviewRequest.path, "--reporter", "text"], environment);
  assert.ok(page.match(/^Next command: (.+)$/m)?.[1].includes(replacement.reviewRequest.path));
});

test("when an opted-in provider is reinstalled during semantic review, evaluation and reporting retain the original standard", async (context) => {
  // Arrange
  const current = await fixture(context, {
    verificationDependencies: ["probe-dependency"],
  });
  const prepared = await current.prepareReview();
  const request = prepared[0].reviewRequest;
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, { agentDir: current.agentDir });
  const [active] = await current.prepareReview();
  await rm(join(current.root, "plugins"), { recursive: true });
  const reviewSubdirectory = await execute(
    process.execPath,
    [current.paths.launcher, "review", request.requestId, "--reporter", "text"],
    {
      cwd: join(current.project, "src"),
      timeout: 30_000,
    },
  );
  const page = reviewSubdirectory.stdout;
  const pageCount = Number(page.match(/Page index: 0 of (\d+)/)[1]);
  for (let index = 1; index < pageCount; index++) {
    await current.cli(["review", request.requestId, "--reporter", "text", "--page", String(index)]);
  }
  const assessment = {
    requestId: request.requestId,
    status: "PASS",
    summary: "The value is positive",
    rationale: "The complete source exports one positive value",
    citations: [
      {
        path: "src/value.js",
        line: 1,
        quote: "export const value = 1;",
      },
    ],
  };

  // Act
  const result = JSON.parse(
    await current.cli(["evaluate", request.requestId, "--assessment", JSON.stringify(assessment)]),
  )[0];
  const reported = JSON.parse(await current.cli(["review", request.path]))[0];
  const activeDiagnostics = JSON.parse(await current.cli(["diagnostics", active.reviewRequest.requestId]));

  // Assert
  assert.equal(result.status, "PASS");
  const nextCommand = page.match(/^Next command: (.+)$/m)?.[1];
  assert.ok(nextCommand?.includes(request.requestId));
  assert.ok(!nextCommand.includes(request.path));
  assert.equal(activeDiagnostics.status, "PENDING");
  assert.equal(activeDiagnostics.currentId, active.reviewRequest.requestId);
  assert.equal(result.generation.id, current.initial.id);
  assert.equal(reported.status, "PASS");
});

test("when candidate contents change after preparation, activation preserves the working generation", async (context) => {
  // Arrange
  const current = await fixture(context);
  const candidate = await current.replacement();
  const directory = generationDirectory(current.paths.root, candidate.id);
  await writeFile(join(directory, "node_modules", "probe-provider", "version.mjs"), "throw Error('broken');\n");

  // Act
  let failure;
  try {
    await activateGeneration(candidate.id, { agentDir: current.agentDir });
  } catch (error) {
    failure = error.message;
  }
  const [result] = await current.runVersionCheck();

  // Assert
  assert.equal(failure, "Generation artifacts changed after preparation");
  assert.equal(result.summary, "1.0.0");
  assert.equal(result.generation.id, current.initial.id);
});

test("when the activation lock owner is interrupted, the working generation remains usable", async (context) => {
  // Arrange
  const current = await fixture(context);
  const module = import.meta.resolve("#root/bin/runtime/generation-store.mjs");
  const script = `import { withRuntimeLock } from ${JSON.stringify(module)};
await withRuntimeLock(${JSON.stringify(current.paths.root)}, async () => {
  console.log('locked');
  await new Promise(() => setInterval(() => {}, 1000));
});`;
  const process = spawn(globalThis.process.execPath, ["--input-type=module", "-e", script]);
  context.after(() => process.kill("SIGKILL"));
  await once(process.stdout, "data");

  // Act
  process.kill("SIGKILL");
  await once(process, "exit");
  const [result] = await current.runVersionCheck();

  // Assert
  assert.equal(result.summary, "1.0.0");
});

test("when an idle review loses its last lease, the next run expires it without breaking a newer review", async (context) => {
  // Arrange
  const current = await fixture(context);
  const [old] = await current.prepareReview();
  const { path, requestId } = old.reviewRequest;
  const states = join(dirname(dirname(path)), "states");
  const [name] = await readdir(states);
  const state = JSON.parse(await readFile(join(states, name), "utf8"));
  state.diagnostics.lastOperationAt = Date.now() - 8 * 86400000;
  await writeJson(join(states, name), state);
  const directory = generationDirectory(current.paths.root, current.initial.id);
  const lease = join(directory, "leases", "busy.json");
  await writeJson(lease, { pid: process.pid });
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, { agentDir: current.agentDir });
  const [recent] = await current.prepareReview();
  const held = JSON.parse(await current.cli(["generation", "collect"]));

  // Act
  await rm(lease);
  const collected = JSON.parse(await current.cli(["generation", "collect"]));
  const repeated = JSON.parse(await current.cli(["generation", "collect"]));
  const resumed = JSON.parse(await current.cli(["review", recent.reviewRequest.requestId]));

  // Assert
  assert.equal(held.retained.leased, 1);
  assert.equal(collected.expired, 1);
  assert.deepEqual(collected.removed, [current.initial.id]);
  assert.equal(repeated.expired, 0);
  assert.deepEqual(repeated.removed, []);
  assert.equal(resumed[0].reviewRequest.requestId, recent.reviewRequest.requestId);
  await assert.rejects(lstat(directory), { code: "ENOENT" });
  await assert.rejects(lstat(path), { code: "ENOENT" });
  await assert.rejects(current.cli(["diagnostics", requestId]), /expired.*--fresh/);
  await assert.rejects(current.cli(["review", path]), /expired.*--fresh/);
  const malformed = join(dirname(path), `invalid.${requestId}.json`);
  await assert.rejects(current.cli(["review", malformed]), /Invalid review request path/);
  const malformedId = path.replace(requestId, "-".repeat(36));
  await assert.rejects(current.cli(["review", malformedId]), /Invalid review request path/);
});

test("when first publication stops before state exists, collection preserves the packet until a fresh run", async (context) => {
  // Arrange
  const current = await fixture(context);
  const [initial] = await current.prepareReview();
  const path = initial.reviewRequest.path;
  const states = join(dirname(dirname(path)), "states");
  const [name] = await readdir(states);
  await rm(join(states, name));

  // Act
  const held = JSON.parse(await current.cli(["generation", "collect"]));
  const packet = JSON.parse(await readFile(path, "utf8"));
  const [fresh] = await current.prepareReview();
  const [resumed] = JSON.parse(await current.cli(["review", fresh.reviewRequest.requestId]));

  // Assert
  assert.equal(held.retained.uncertain, 1);
  assert.equal(packet.payload.requestId, initial.reviewRequest.requestId);
  assert.equal(resumed.status, "PENDING");
  await assert.rejects(lstat(path), { code: "ENOENT" });
});

test("when expiry stops after removing a packet, the next run reclaims only its recorded state", async (context) => {
  // Arrange
  const current = await fixture(context);
  const [old] = await current.prepareReview();
  const { path, requestId } = old.reviewRequest;
  const project = dirname(dirname(path));
  const [name] = await readdir(join(project, "states"));
  const state = join(project, "states", name);
  const digest = createHash("sha256")
    .update(await readFile(state))
    .digest("hex");
  await writeFile(
    join(project, "expired.json"),
    JSON.stringify([{ id: requestId, at: Date.now(), state: name, digest }]),
    { mode: 0o600 },
  );
  await rm(path);
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, { agentDir: current.agentDir });

  // Act
  const [newer] = await current.prepareReview();
  const diagnostics = JSON.parse(await current.cli(["diagnostics", newer.reviewRequest.requestId]));

  // Assert
  assert.equal(diagnostics.currentId, newer.reviewRequest.requestId);
  assert.equal(diagnostics.status, "PENDING");
  await assert.rejects(lstat(state), { code: "ENOENT" });
  await assert.rejects(lstat(generationDirectory(current.paths.root, current.initial.id)), { code: "ENOENT" });
  await assert.rejects(current.cli(["review", requestId]), /expired.*--fresh/);
});

test("when another profile stops before pinning Git source, preparation cannot retain unrelated review evidence", async (context) => {
  // Arrange
  const current = await fixture(context);
  const publisher = await fixture(context);
  const [review] = await current.prepareReview();
  const states = join(dirname(dirname(review.reviewRequest.path)), "states");
  const [name] = await readdir(states);
  const state = JSON.parse(await readFile(join(states, name), "utf8"));
  state.diagnostics.lastOperationAt = 1;
  await writeJson(join(states, name), state);
  const git = (...args) => execFileSync("git", args, { cwd: current.project });
  git("add", "src/value.js");
  git("-c", "user.name=Verifier Test", "-c", "user.email=verifier@example.com", "commit", "-qm", "Delivery");
  const { stdout } = await execute(
    process.execPath,
    [publisher.paths.launcher, "handoff", "prepare", "--base", "HEAD~1"],
    {
      cwd: current.project,
      env: { ...process.env, TMPDIR: current.root },
    },
  );
  const handoff = JSON.parse(stdout);
  // Recreate the published record left by a pre-lock writer before update-ref.
  git("update-ref", "-d", `refs/omp-verifier/deliveries/${handoff.id}`, handoff.tipCommit);
  const emptySlot = join(dirname(dirname(handoff.handoffPath)), randomUUID());
  await mkdir(emptySlot, { mode: 0o700 });
  const truncated = join(dirname(emptySlot), randomUUID());
  await mkdir(truncated, { mode: 0o700 });
  await writeFile(join(truncated, "handoff.json"), "{", { mode: 0o600 });

  // Act
  const collected = JSON.parse(await current.cli(["generation", "collect"]));

  // Assert
  assert.equal(collected.expired, 1);
  assert.equal(JSON.parse(await readFile(handoff.handoffPath, "utf8")).status, "PREPARED");
  assert.deepEqual(await readdir(emptySlot), []);
  assert.equal(await readFile(join(truncated, "handoff.json"), "utf8"), "{");
});

test("when a handoff is being published, collection skips staging but retires unrelated generations", async (context) => {
  // Arrange
  const current = await fixture(context);
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, { agentDir: current.agentDir });
  const directory = join(current.root, `omp-verifier-deliveries-${process.getuid()}`);
  await mkdir(directory, { mode: 0o700 });
  const publisher = await open(directory, "r");
  context.after(() => publisher.close());
  if (!(await acquireFileLease(publisher))) throw new Error("Could not start the isolated publisher");

  const staging = join(directory, `.preparing-${randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  await writeFile(join(staging, "handoff.json"), "{", { mode: 0o600 });

  // Act
  const busy = JSON.parse(await current.cli(["generation", "collect"]));
  const interrupted = await readFile(join(staging, "handoff.json"), "utf8");
  await publisher.close();
  const finished = JSON.parse(await current.cli(["generation", "collect"]));

  // Assert
  assert.equal(busy.retained.locked, 1);
  assert.equal(interrupted, "{");
  assert.deepEqual(busy.removed, [current.initial.id]);
  assert.deepEqual(finished.removed, []);
  await assert.rejects(lstat(staging), { code: "ENOENT" });
});

test("when delivery staging is unreadable, collection reports it and still retires unrelated runtimes", async (context) => {
  // Arrange
  const current = await fixture(context);
  const candidate = await current.replacement();
  await activateGeneration(candidate.id, { agentDir: current.agentDir });
  const invalid = join(current.root, "not-a-directory");
  await writeFile(invalid, "keep");

  // Act
  const report = JSON.parse(await current.cli(["generation", "collect"], { TMPDIR: invalid }));

  // Assert
  assert.match(report.stagingError, /ENOTDIR/);
  assert.deepEqual(report.removed, [current.initial.id]);
  assert.equal(await readFile(invalid, "utf8"), "keep");
});

test("when activation overtakes manual collection, its original runtime survives until exit", async (context) => {
  // Arrange
  const current = await fixture(context);
  const candidate = await current.replacement();
  const original = generationDirectory(current.paths.root, current.initial.id);
  const lease = join(original, "leases", "collector.json");
  await writeJson(lease, { pid: process.pid });
  await activateGeneration(candidate.id, { agentDir: current.agentDir });

  // Act
  const coordinator = join(original, "node_modules", "omp-verifier", "bin", "omp-verifier.js");
  const { stdout } = await execute(process.execPath, [coordinator, "generation", "collect"], {
    cwd: current.project,
    env: {
      ...process.env,
      TMPDIR: current.root,
      PI_CODING_AGENT_DIR: current.agentDir,
      OMP_VERIFIER_COLLECTION_LEASE: lease,
    },
  });
  await rm(lease);
  const later = JSON.parse(await current.cli(["generation", "collect"]));

  // Assert
  assert.deepEqual(JSON.parse(stdout).removed, []);
  assert.deepEqual(later.removed, [current.initial.id]);
});

test("when finished generations are collected, the active artifact remains available", async (context) => {
  // Arrange
  const current = await fixture(context);
  const candidate = await current.replacement();

  // Act
  await activateGeneration(candidate.id, { agentDir: current.agentDir });
  await current.cli(["generation", "collect"]);
  const old = generationDirectory(current.paths.root, current.initial.id);
  let removed = false;
  try {
    await readFile(join(old, "generation.json"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    removed = true;
  }
  const active = await withRuntimeLock(current.paths.root, () => activeGeneration(current.paths.root));

  // Assert
  assert.equal(removed, true);
  assert.equal(active.id, candidate.id);
});
