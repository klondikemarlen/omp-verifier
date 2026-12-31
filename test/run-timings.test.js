import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, on, once } from "node:events";
import { watch } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { installRuntime, runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import {
  readTimingHistory,
  saveTimingAssessment,
  saveTimingRun,
  watchAutomaticTiming,
} from "#root/omp-plugin/timing-history.js";

const cliPath = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));

async function timingFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-run-timings-"));
  t.after(() =>
    rm(root, {
      recursive: true,
      force: true,
    }),
  );
  const cwd = join(root, "checkout");
  const agentDirectory = join(root, "agent");
  const packageDirectory = join(root, "plugins", "node_modules");
  const provider = join(packageDirectory, "publisher");
  await mkdir(cwd);
  await mkdir(provider, {
    recursive: true,
  });
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    PI_CODING_AGENT_DIR: agentDirectory,
    OMP_VERIFIER_PACKAGE_DIRECTORY: packageDirectory,
  };

  async function commitSource(path = "source.js", content = "export const value = 1;\n") {
    const gitOptions = {
      cwd,
      env,
    };
    execFileSync("git", ["init", "--quiet"], gitOptions);
    await writeFile(join(cwd, path), content);
    execFileSync("git", ["add", "--", path], gitOptions);
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Verifier Test",
        "-c",
        "user.email=verifier@example.com",
        "commit",
        "--quiet",
        "-m",
        "Initial source",
      ],
      gitOptions,
    );
  }

  async function installChecks(verifications) {
    await writeFile(
      join(provider, "package.json"),
      JSON.stringify({
        name: "publisher",
        omp: {
          extensions: ["./index.js"],
          verifications,
        },
      }),
    );
  }

  function run(...args) {
    return spawnSync(process.execPath, [cliPath, ...args], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  function useTimingStore() {
    const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDirectory;
    t.after(() => {
      if (previousAgentDirectory === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
      }
    });
  }

  return {
    cwd,
    agentDirectory,
    provider,
    env,
    commitSource,
    installChecks,
    run,
    useTimingStore,
  };
}

async function waitForCheckStart(path, signal) {
  for (;;) {
    try {
      await access(path);
      return;
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    await delay(10, undefined, {
      signal,
    });
  }
}

function killProcessGroup(pid) {
  if (!pid) return;

  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") {
      throw error;
    }
  }
}

function assertStartedCheck(check, id, timeoutMs, runStartedAt) {
  const { startedAt, ...observation } = check;
  assert.ok(Number.isSafeInteger(startedAt));
  assert.ok(startedAt >= runStartedAt);
  assert.deepEqual(observation, {
    id,
    status: "STARTED",
    durationMs: null,
    timeoutMs,
  });
}

async function readTimingsAfterFastCheck({ agentDirectory, run }, checkId, signal) {
  // Filesystem notifications wake the CLI reader; only its output proves progress.
  const watcher = watch(agentDirectory, {
    recursive: true,
  });
  const changes = on(watcher, "change", {
    signal,
    close: ["close"],
  });
  try {
    for (;;) {
      const report = run("timings", "--reporter", "json");
      assert.equal(report.status, 0, report.stderr);
      const records = JSON.parse(report.stdout);
      if (records[0]?.checks.some((check) => check.id === checkId && check.status === "PASS")) {
        return records;
      }

      const { done } = await changes.next();
      assert.ok(!done, "Timing observation stopped before fast check completed");
    }
  } finally {
    watcher.close();
  }
}

async function interruptInstalledRun(fixture, signal) {
  const { cwd, agentDirectory, provider, env, commitSource, installChecks } = fixture;
  await commitSource();
  const checkId = "publisher:slow";
  const readyFile = "slow-check-started";
  await installChecks([
    {
      id: checkId,
      label: "Slow check",
      description: "Waits for the test to interrupt verification.",
      entry: "./slow.mjs",
      timeoutMs: 40_000,
    },
  ]);
  await writeFile(
    join(provider, "slow.mjs"),
    `
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

await delay(150);
await writeFile(${JSON.stringify(readyFile)}, "");
await delay(30_000);
`,
  );
  await installRuntime(agentDirectory);
  const { launcher } = runtimePaths(agentDirectory);
  const child = spawn(process.execPath, [launcher, "run", "source.js", "--rule", checkId], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  const timeout = AbortSignal.timeout(20_000);
  const completion = once(child, "close", {
    signal: timeout,
  });
  const readiness = new AbortController();
  try {
    await Promise.race([
      waitForCheckStart(join(cwd, readyFile), readiness.signal),
      completion.then(([code, exitSignal]) => {
        assert.fail(`Launcher exited before the check started: ${code ?? exitSignal}`);
      }),
    ]);

    // Killing only the launcher could leave the coordinator running without a signal.
    if (signal === "SIGKILL") {
      killProcessGroup(child.pid);
    } else {
      assert.ok(child.kill(signal));
    }

    const [code, exitSignal] = await completion;
    assert.equal(code, null);
    assert.equal(exitSignal, signal);
    assert.equal(stdout, "");
  } finally {
    readiness.abort();
    killProcessGroup(child.pid);
  }
}

test("when source changes between run and automatic, history retains both outcomes without storing private input or output", async (t) => {
  // Arrange
  const { cwd, agentDirectory, provider, env, commitSource, installChecks, run } = await timingFixture(t);
  const toolCallId = "private-native-tool-call-id";
  env.PI_TOOL_CALL_ID = toolCallId;
  const updates = new EventEmitter();
  const checkId = "publisher:source";
  const sourcePath = "private-source.fixture";
  await installChecks([
    {
      id: checkId,
      label: "Source check",
      description: "Reports whether the source fixture was corrected.",
      entry: "./private-command.mjs",
      pathTriggers: [sourcePath],
    },
  ]);
  await writeFile(
    join(provider, "private-command.mjs"),
    `
import { appendFile, readFile } from "node:fs/promises";

const source = await readFile(${JSON.stringify(sourcePath)}, "utf8");
const isCorrected = source === "private-source-after";
await appendFile("invocations", ".");
const result = {
  status: isCorrected ? "PASS" : "FAIL",
  summary: "private-summary",
  evidence: source,
  nextCheck: "private-next-check",
};
process.stdout.write(JSON.stringify(result));
process.exitCode = isCorrected ? 0 : 1;
`,
  );
  await commitSource(sourcePath, "private-source-before");

  const dispose = await watchAutomaticTiming(agentDirectory, toolCallId, (run) => {
    if (run.coordinatorMs !== null) {
      updates.emit("finished", run);
    }
  });
  t.after(dispose);
  const observedFinish = once(updates, "finished", {
    signal: AbortSignal.timeout(5_000),
  });

  // Act
  const failed = run("run", sourcePath, "--rule", checkId);
  await writeFile(join(cwd, sourcePath), "private-source-after");
  const corrected = run("automatic", sourcePath, "--reporter", "text", "--failures-only");
  const report = run("timings", "--reporter", "json");
  const invocations = await readFile(join(cwd, "invocations"), "utf8");
  const storedEntries = await readdir(agentDirectory, {
    recursive: true,
    withFileTypes: true,
  });
  const storedContent = await Promise.all(
    storedEntries
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8")),
  );
  const [observedRun] = await observedFinish;

  // Assert
  assert.equal(failed.status, 1, failed.stderr);
  assert.deepEqual(JSON.parse(failed.stdout), [
    {
      id: checkId,
      status: "FAIL",
      summary: "private-summary",
      evidence: "private-source-before",
      nextCheck: "private-next-check",
      scope: {
        mode: "changed-files",
        attribution: "provider-owned",
        repositoryRoot: cwd,
        changedPaths: [sourcePath],
      },
    },
  ]);
  assert.equal(corrected.status, 0, corrected.stderr);
  assert.equal(corrected.stdout, "");
  assert.equal(report.status, 0, report.stderr);
  assert.equal(invocations, "..");
  assert.ok(storedContent.length > 0);
  const privateData = /private-source|private-summary|private-next-check|private-command|private-native-tool-call-id/;
  assert.doesNotMatch(report.stdout, privateData);
  assert.doesNotMatch(storedContent.join("\n"), privateData);
  assert.ok(!storedContent.join("\n").includes(cwd));

  assert.doesNotMatch(report.stdout, /toolCallIdHash/);
  const runs = JSON.parse(report.stdout);
  assert.deepEqual(
    runs.map((run) => run.command),
    ["automatic", "run"],
  );
  const [newer, older] = runs;
  assert.notEqual(newer.id, older.id);
  assert.equal(observedRun.id, newer.id);
  assert.deepEqual(observedRun.checks, newer.checks);
  assert.ok(!Object.hasOwn(observedRun, "toolCallIdHash"));
  assert.ok(Number.isSafeInteger(newer.startedAt));
  assert.ok(Number.isSafeInteger(older.startedAt));
  assert.ok(newer.startedAt >= older.startedAt);
  assert.deepEqual(
    newer.checks.map((check) => [check.id, check.status]),
    [[checkId, "PASS"]],
  );
  assert.deepEqual(
    older.checks.map((check) => [check.id, check.status]),
    [[checkId, "FAIL"]],
  );
  for (const run of runs) {
    assert.ok(run.checks[0].durationMs > 0);
    assert.ok(run.coordinatorMs >= run.checks[0].durationMs);
    assert.equal(run.fullRunMs, run.coordinatorMs);
    assert.ok(!Object.hasOwn(run, "cancelledAfterMs"));
    assert.ok(!Object.hasOwn(run, "cancellationSignal"));
  }
});

test("when two checks in a manual run overlap, wall time contains each check without adding their durations", async (t) => {
  // Arrange
  const { provider, commitSource, installChecks, run } = await timingFixture(t);
  await commitSource();
  const checks = ["first", "second"].map((name) => ({
    id: `publisher:${name}`,
    label: name,
    description: "Synchronizes with the peer check before passing.",
    entry: `./${name}.mjs`,
    pathTriggers: ["source.js"],
    timeoutMs: 12_000,
  }));
  await installChecks(checks);
  for (const [name, peer] of [
    ["first", "second"],
    ["second", "first"],
  ]) {
    await writeFile(
      join(provider, `${name}.mjs`),
      `
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

writeFileSync(${JSON.stringify(name)}, "ready");
while (!existsSync(${JSON.stringify(peer)})) {
  await delay(10);
}
// Hold a common interval after both checks are running, rather than assuming
// the two subprocesses will be scheduled within a fixed startup window.
await delay(750);
process.stdout.write(JSON.stringify({
  status: "PASS",
  summary: "Both checks reached the barrier.",
}));
`,
    );
  }

  // Act
  const verified = run("run", "source.js", "--tier", "quality");
  const report = run("timings", "--reporter", "json");

  // Assert
  assert.equal(verified.status, 0, verified.stdout || verified.stderr);
  assert.equal(report.status, 0, report.stderr);
  const [record] = JSON.parse(report.stdout);
  assert.deepEqual(record.checks.map((check) => check.id).sort(), ["publisher:first", "publisher:second"]);
  assert.deepEqual(
    record.checks.map((check) => check.status),
    ["PASS", "PASS"],
  );
  const durations = record.checks.map((check) => check.durationMs);
  assert.ok(durations.every((duration) => duration > 0));
  assert.ok(record.coordinatorMs >= Math.max(...durations));
  assert.ok(record.coordinatorMs < durations[0] + durations[1]);
  assert.equal(record.fullRunMs, record.coordinatorMs);
});

test("when a fast check finishes while another is gated, a separate timings reader sees both states on the same manual run", async (t) => {
  // Arrange
  const fixture = await timingFixture(t);
  const { cwd, env, provider, commitSource, installChecks, run } = fixture;
  await commitSource();
  const socketPath = join(cwd, "check.sock");
  const server = createServer();
  const listening = once(server, "listening");
  server.listen(socketPath);
  t.after(() => server.close());
  await listening;

  const fastId = "publisher:fast";
  const slowId = "publisher:gated";
  const fastTimeoutMs = 10_000;
  const slowTimeoutMs = 40_000;
  await installChecks([
    {
      id: fastId,
      label: "Fast check",
      description: "Passes without waiting for the gate.",
      entry: "./fast.mjs",
      pathTriggers: ["source.js"],
      timeoutMs: fastTimeoutMs,
    },
    {
      id: slowId,
      label: "Gated check",
      description: "Waits for the observer to release the gate.",
      entry: "./gated.mjs",
      pathTriggers: ["source.js"],
      timeoutMs: slowTimeoutMs,
    },
  ]);
  await writeFile(
    join(provider, "fast.mjs"),
    `
process.stdout.write(JSON.stringify({
  status: "PASS",
  summary: "Fast check passed.",
}));
`,
  );
  await writeFile(
    join(provider, "gated.mjs"),
    `
import { once } from "node:events";
import { createConnection } from "node:net";

const gate = createConnection(${JSON.stringify(socketPath)});
await once(gate, "end");
process.stdout.write(JSON.stringify({
  status: "PASS",
  summary: "Gated check passed.",
}));
`,
  );

  // Act
  const timeout = AbortSignal.timeout(20_000);
  const connected = once(server, "connection", {
    signal: timeout,
  });
  const beforeRun = Date.now();
  const child = spawn(process.execPath, [cliPath, "run", "source.js", "--tier", "quality"], {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  const completion = once(child, "close", {
    signal: timeout,
  });
  const prematureExit = completion.then(([code, exitSignal]) => {
    assert.fail(`Verification exited before the gate opened: ${code ?? exitSignal}`);
  });
  let gate;
  try {
    [gate] = await Promise.race([connected, prematureExit]);
    const inProgress = await readTimingsAfterFastCheck(fixture, fastId, timeout);

    // Assert
    assert.equal(inProgress.length, 1);
    const [activeRun] = inProgress;
    assert.ok(activeRun.startedAt >= beforeRun);
    assert.equal(activeRun.coordinatorMs, null);
    assert.equal(activeRun.fullRunMs, null);
    assert.equal(activeRun.checks.length, 2);
    const fast = activeRun.checks.find((check) => check.id === fastId);
    const slow = activeRun.checks.find((check) => check.id === slowId);
    assert.equal(fast.status, "PASS");
    assert.ok(Number.isSafeInteger(fast.startedAt));
    assert.ok(fast.startedAt >= activeRun.startedAt);
    assert.ok(fast.durationMs > 0);
    assert.equal(fast.timeoutMs, fastTimeoutMs);
    assert.ok(!Object.hasOwn(fast, "timedOut"));
    assertStartedCheck(slow, slowId, slowTimeoutMs, activeRun.startedAt);
    assert.equal(stdout, "");

    // Release the check and read the same run again after the verdict.
    gate.end();
    const [code, exitSignal] = await completion;
    assert.equal(code, 0, stdout);
    assert.equal(exitSignal, null);
    assert.deepEqual(
      JSON.parse(stdout).map(({ scope, ...result }) => ({ ...result, paths: scope.changedPaths })),
      [
        {
          id: fastId,
          status: "PASS",
          summary: "Fast check passed.",
          paths: ["source.js"],
        },
        {
          id: slowId,
          status: "PASS",
          summary: "Gated check passed.",
          paths: ["source.js"],
        },
      ],
    );
    const report = run("timings", "--reporter", "json");
    assert.equal(report.status, 0, report.stderr);
    const finished = JSON.parse(report.stdout);
    assert.equal(finished.length, 1);
    const [finishedRun] = finished;
    assert.equal(finishedRun.id, activeRun.id);
    assert.equal(finishedRun.startedAt, activeRun.startedAt);
    assert.equal(finishedRun.checks.length, 2);
    assert.deepEqual(
      finishedRun.checks.find((check) => check.id === fastId),
      fast,
    );
    const finishedSlow = finishedRun.checks.find((check) => check.id === slowId);
    assert.deepEqual(finishedSlow, {
      ...slow,
      status: "PASS",
      durationMs: finishedSlow.durationMs,
    });
    assert.ok(finishedSlow.durationMs > 0);
    assert.ok(finishedRun.coordinatorMs >= finishedSlow.durationMs);
    assert.equal(finishedRun.fullRunMs, finishedRun.coordinatorMs);
  } finally {
    gate?.destroy();
    killProcessGroup(child.pid);
  }
});

test("when a check exhausts its execution budget, timings records an observed timeout without changing the verdict", async (t) => {
  // Arrange
  const { cwd, provider, commitSource, installChecks, run } = await timingFixture(t);
  await commitSource();
  const id = "publisher:timeout";
  const timeoutMs = 500;
  await installChecks([
    {
      id,
      label: "Timeout check",
      description: "Cannot finish before the verifier's budget expires.",
      entry: "./timeout.mjs",
      timeoutMs,
    },
  ]);
  await writeFile(
    join(provider, "timeout.mjs"),
    `
import { setTimeout as delay } from "node:timers/promises";

await delay(30_000);
`,
  );

  // Act
  const verified = run("run", "source.js", "--rule", id);
  const report = run("timings", "--reporter", "json");

  // Assert
  assert.equal(verified.status, 1, verified.stderr);
  assert.deepEqual(JSON.parse(verified.stdout), [
    {
      id,
      status: "ERROR",
      summary: "Verification timed out",
      nextCheck: `Inspect ${id} execution and rerun the same check.`,
      scope: {
        mode: "changed-files",
        attribution: "provider-owned",
        repositoryRoot: cwd,
        changedPaths: ["source.js"],
      },
    },
  ]);
  assert.equal(report.status, 0, report.stderr);
  const [record] = JSON.parse(report.stdout);
  assert.equal(record.checks.length, 1);
  const [{ startedAt, durationMs, ...observation }] = record.checks;
  assert.deepEqual(observation, {
    id,
    status: "ERROR",
    timeoutMs,
    timedOut: true,
  });
  assert.ok(Number.isSafeInteger(startedAt));
  assert.ok(startedAt >= record.startedAt);
  assert.ok(durationMs > 0);
});

test("when no automatic check is selected and a rule selector is unknown, history shows no invented check runtime", async (t) => {
  // Arrange
  const { commitSource, run } = await timingFixture(t);
  await commitSource();
  const unknownId = "publisher:private-selector";

  // Act
  const empty = run("automatic", "--reporter", "text", "--failures-only");
  const unknown = run("run", "source.js", "--rule", unknownId);
  const report = run("timings", "--reporter", "json");

  // Assert
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, "");
  assert.equal(unknown.status, 1, unknown.stderr);
  assert.deepEqual(JSON.parse(unknown.stdout), [
    {
      id: unknownId,
      status: "BLOCKED",
      summary: "Verification check is not installed",
    },
  ]);
  assert.equal(report.status, 0, report.stderr);
  const runs = JSON.parse(report.stdout);
  assert.deepEqual(
    runs.map((run) => run.command),
    ["run", "automatic"],
  );
  const [blocked, unselected] = runs;
  assert.deepEqual(blocked.checks, [
    {
      id: "unidentified",
      status: "BLOCKED",
      durationMs: null,
    },
  ]);
  assert.deepEqual(unselected.checks, []);
});

test("when the installed launcher receives SIGTERM, history reports observed cancellation without a verdict", async (t) => {
  // Arrange
  const fixture = await timingFixture(t);

  // Act
  await interruptInstalledRun(fixture, "SIGTERM");
  const json = fixture.run("timings", "--reporter", "json");
  const text = fixture.run("timings", "--reporter", "text");

  // Assert
  assert.equal(json.status, 0, json.stderr);
  assert.equal(text.status, 0, text.stderr);
  const runs = JSON.parse(json.stdout);
  assert.equal(runs.length, 1);
  const [record] = runs;
  assert.equal(record.command, "run");
  assert.equal(record.cancellationSignal, "SIGTERM");
  assert.ok(Number.isSafeInteger(record.cancelledAfterMs));
  assert.ok(record.cancelledAfterMs >= 100);
  assert.equal(record.coordinatorMs, null);
  assert.equal(record.fullRunMs, null);
  assert.equal(record.checks.length, 1);
  assertStartedCheck(record.checks[0], "publisher:slow", 40_000, record.startedAt);
  assert.match(text.stdout, /Cancelled after \d[^\n]* \(SIGTERM\); full run unknown\./);
  assert.doesNotMatch(text.stdout, /Coordinator finish not observed/);
});

test("when SIGKILL leaves no cancellation witness, history keeps the finish unknown", async (t) => {
  // Arrange
  const fixture = await timingFixture(t);

  // Act
  await interruptInstalledRun(fixture, "SIGKILL");
  const json = fixture.run("timings", "--reporter", "json");
  const text = fixture.run("timings", "--reporter", "text");

  // Assert
  assert.equal(json.status, 0, json.stderr);
  assert.equal(text.status, 0, text.stderr);
  const runs = JSON.parse(json.stdout);
  assert.equal(runs.length, 1);
  const [record] = runs;
  assert.equal(record.command, "run");
  assert.ok(!Object.hasOwn(record, "cancellationSignal"));
  assert.ok(!Object.hasOwn(record, "cancelledAfterMs"));
  assert.equal(record.coordinatorMs, null);
  assert.equal(record.fullRunMs, null);
  assert.equal(record.checks.length, 1);
  assertStartedCheck(record.checks[0], "publisher:slow", 40_000, record.startedAt);
  assert.match(text.stdout, /Coordinator finish not observed; full run unknown\./);
  assert.doesNotMatch(text.stdout, /Cancelled after/);

  fixture.useTimingStore();
  t.mock.timers.enable({
    apis: ["Date"],
    now: record.checks[0].startedAt + record.checks[0].timeoutMs + 1,
  });
  const [later] = await readTimingHistory(fixture.cwd);
  assert.deepEqual(later, record);
});

test("when cancellation is immediate, history preserves zero elapsed milliseconds", async (t) => {
  // Arrange
  const { cwd, useTimingStore } = await timingFixture(t);
  useTimingStore();

  // Act
  await saveTimingRun(cwd, {
    id: randomUUID(),
    command: "run",
    startedAt: 1,
    coordinatorMs: null,
    generation: null,
    checks: [],
    cancelledAfterMs: 0,
    cancellationSignal: "SIGINT",
  });

  // Assert
  const [record] = await readTimingHistory(cwd);
  assert.equal(record.cancelledAfterMs, 0);
  assert.equal(record.cancellationSignal, "SIGINT");
  assert.equal(record.fullRunMs, null);
});

test("when cancellation metadata is incomplete or contradictory, history rejects the observation", async (t) => {
  // Arrange
  const { cwd, useTimingStore } = await timingFixture(t);
  useTimingStore();
  const startedRun = {
    id: randomUUID(),
    command: "run",
    startedAt: 1,
    coordinatorMs: null,
    generation: null,
    checks: [],
  };
  const invalidObservations = [
    {
      cancelledAfterMs: 12,
    },
    {
      cancellationSignal: "SIGTERM",
    },
    {
      cancelledAfterMs: 12,
      cancellationSignal: "SIGKILL",
    },
    {
      cancelledAfterMs: -1,
      cancellationSignal: "SIGTERM",
    },
    {
      cancelledAfterMs: 1.5,
      cancellationSignal: "SIGTERM",
    },
    {
      cancelledAfterMs: null,
      cancellationSignal: "SIGTERM",
    },
    {
      cancelledAfterMs: 12,
      cancellationSignal: "SIGTERM",
      coordinatorMs: 15,
    },
  ];

  // Act and Assert
  for (const observation of invalidObservations) {
    await assert.rejects(
      saveTimingRun(cwd, {
        ...startedRun,
        ...observation,
      }),
      /Invalid verifier timing cancellation/,
      JSON.stringify(observation),
    );
  }
});

test("when retained verify snapshots predate the run command, the CLI still reads their private timing history", async (t) => {
  // Arrange
  const { cwd, agentDirectory, run, useTimingStore } = await timingFixture(t);
  useTimingStore();
  const id = randomUUID();
  const check = {
    id: "publisher:older",
    status: "PASS",
    durationMs: 3,
  };
  await saveTimingRun(cwd, {
    id,
    command: "run",
    startedAt: 1,
    coordinatorMs: 5,
    generation: null,
    checks: [check],
  });
  const directory = join(agentDirectory, "verifier", "timings", "runs");
  const [filename] = await readdir(directory);
  const path = join(directory, filename);
  const snapshot = JSON.parse(await readFile(path, "utf8"));
  snapshot.command = "verify";
  snapshot.checks[0].summary = "private-old-summary";
  await writeFile(path, JSON.stringify(snapshot));

  // Act
  const report = run("timings", "--reporter", "json");

  // Assert
  assert.equal(report.status, 0, report.stderr);
  assert.deepEqual(JSON.parse(report.stdout), [
    {
      id,
      command: "verify",
      startedAt: 1,
      coordinatorMs: 5,
      checks: [check],
      generation: null,
      fullRunMs: 5,
    },
  ]);
});

test("when more than ten runs exist, the CLI defaults to the ten newest in the current checkout", async (t) => {
  // Arrange
  const { cwd, agentDirectory, run, useTimingStore } = await timingFixture(t);
  useTimingStore();
  await mkdir(agentDirectory);
  const ids = [];
  for (let startedAt = 1; startedAt <= 11; startedAt += 1) {
    const id = randomUUID();
    ids.push(id);
    await saveTimingRun(cwd, {
      id,
      command: "run",
      startedAt,
      coordinatorMs: 5,
      generation: null,
      checks: [],
    });
  }
  await saveTimingRun(agentDirectory, {
    id: randomUUID(),
    command: "run",
    startedAt: 12,
    coordinatorMs: 5,
    generation: null,
    checks: [],
  });

  // Act
  const report = run("timings", "--reporter", "json");
  const limited = run("timings", "--reporter", "json", "--limit", "1");

  // Assert
  assert.equal(report.status, 0, report.stderr);
  assert.deepEqual(
    JSON.parse(report.stdout).map((record) => record.id),
    ids.slice(1).reverse(),
  );
  assert.equal(limited.status, 0, limited.stderr);
  assert.deepEqual(
    JSON.parse(limited.stdout).map((record) => record.id),
    [ids.at(-1)],
  );
});

test("when a semantic check is pending, only its matching terminal assessment completes the run", async (t) => {
  // Arrange
  const { cwd, useTimingStore } = await timingFixture(t);
  useTimingStore();
  const requestId = randomUUID();
  const startedAt = 1_000;
  await saveTimingRun(cwd, {
    id: randomUUID(),
    command: "run",
    startedAt,
    coordinatorMs: 20,
    generation: null,
    checks: [
      {
        id: "publisher:semantic",
        status: "PENDING",
        durationMs: 15,
        requestId,
      },
    ],
  });

  // Act
  await saveTimingAssessment({
    requestId: randomUUID(),
    status: "PASS",
    completedAt: startedAt + 100,
  });
  const [pending] = await readTimingHistory(cwd);
  await saveTimingAssessment({
    requestId,
    status: "FAIL",
    completedAt: startedAt + 200,
  });
  const [finished] = await readTimingHistory(cwd);

  // Assert
  assert.equal(pending.fullRunMs, null);
  assert.equal(pending.checks[0].finalStatus, undefined);
  assert.equal(finished.coordinatorMs, 20);
  assert.equal(finished.fullRunMs, 200);
  assert.equal(finished.checks[0].status, "PENDING");
  assert.equal(finished.checks[0].durationMs, 15);
  assert.equal(finished.checks[0].finalStatus, "FAIL");
});

test("when source changes during a gated sibling check, the CLI withdraws the provisional repair", async (t) => {
  // Arrange
  const { cwd, agentDirectory, env, provider, installChecks, run } = await timingFixture(t);
  const timeout = AbortSignal.timeout(10_000);
  const socketPath = join(provider, "sibling.sock");
  const server = createServer();
  const listening = once(server, "listening", { signal: timeout });
  const connected = once(server, "connection", { signal: timeout });
  server.listen(socketPath);
  t.after(() => server.close());
  await listening;

  const source = "source.js";
  const toolCallId = randomUUID();
  env.PI_TOOL_CALL_ID = toolCallId;
  execFileSync("git", ["init", "--quiet"], { cwd, env });
  await writeFile(join(cwd, source), "first revision");
  await writeFile(join(cwd, "sibling.js"), "sibling input");
  await installChecks([
    {
      id: "publisher:repair",
      label: "Source repair",
      description: "Returns a bounded repair for the selected file.",
      entry: "./repair.mjs",
      pathTriggers: [source],
    },
    {
      id: "publisher:gated",
      label: "Gated sibling",
      description: "Returns only when the test releases it.",
      entry: "./gated.mjs",
      pathTriggers: ["sibling.js"],
    },
  ]);
  await writeFile(
    join(provider, "repair.mjs"),
    `
process.stdout.write(JSON.stringify({
  status: "FAIL",
  summary: "\\u001b[31mRemove the duplicated assignment.\\u001b[0m\\nPRIVATE-SUMMARY-DETAIL",
  evidence: "source.js:7:3 — PRIVATE-RAW-OUTPUT",
  nextCheck: "Keep only the first assignment.\\nPRIVATE-REPAIR-DETAIL",
}));
process.exitCode = 1;
`,
  );
  await writeFile(
    join(provider, "gated.mjs"),
    `
import { once } from "node:events";
import { createConnection } from "node:net";

const gate = createConnection(${JSON.stringify(socketPath)});
await once(gate, "end");
process.stdout.write(JSON.stringify({ status: "PASS", summary: "Sibling passed." }));
`,
  );

  const verified =
    /Provisional finding · publisher:repair · source\.js:7:3 · Remove the duplicated assignment\. · Next: Keep only the first assignment\./;
  const child = spawn(
    process.execPath,
    [cliPath, "automatic", source, "sibling.js", "--progress", "--reporter", "json"],
    {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  t.after(() => killProcessGroup(child.pid));
  const finished = once(child, "close", { signal: timeout });
  const cliUpdates = new EventEmitter();
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
    cliUpdates.emit("output", stderr);
  });
  const cliObservations = on(cliUpdates, "output", { signal: timeout });
  t.after(() => cliObservations.return());

  // Act: wait for actual progress and peer entry, without releasing the sibling.
  const [gate] = await connected;
  t.after(() => gate.destroy());
  for await (const [output] of cliObservations) {
    if (verified.test(output)) break;
  }

  // Assert early user-facing advice and independent timing privacy.
  assert.equal(child.exitCode, null);
  assert.equal(stdout, "");
  const privateText = /PRIVATE-|Remove the duplicated assignment|Keep only the first assignment|source\.js/;
  const currentTimings = run("timings", "--reporter", "json");
  assert.equal(currentTimings.status, 0, currentTimings.stderr);
  assert.doesNotMatch(currentTimings.stdout, privateText);
  assert.ok(!stderr.includes("\u001b"));
  assert.doesNotMatch(stderr, /PRIVATE-/);
  const timingDirectory = join(agentDirectory, "verifier", "timings", "runs");
  const privateFiles = await readdir(timingDirectory);
  const companions = privateFiles.filter((name) => name.endsWith(".progress"));
  assert.equal(companions.length, 1);
  const privateFinding = join(timingDirectory, companions[0]);
  assert.equal((await stat(privateFinding)).mode & 0o077, 0);
  assert.doesNotMatch(await readFile(privateFinding, "utf8"), /PRIVATE-/);
  for (const name of privateFiles.filter((entry) => entry.endsWith(".json"))) {
    assert.doesNotMatch(await readFile(join(timingDirectory, name), "utf8"), privateText);
  }

  await writeFile(join(cwd, "unrelated.js"), "does not belong to either scope");
  // Allow the local metadata observer to run before checking for an unwanted withdrawal.
  await delay(500, undefined, { signal: timeout });
  assert.doesNotMatch(stderr, /withdrawn/);

  // Act: edit the observed file while its sibling is still pending.
  const withdrawalCLI = on(cliUpdates, "output", { signal: timeout });
  t.after(() => withdrawalCLI.return());
  for (const revision of ["second revision", "third revision", "fourth revision"]) {
    await writeFile(join(cwd, source), revision);
  }
  for await (const [output] of withdrawalCLI) {
    if (output.includes("Provisional finding withdrawn: selected inputs changed.")) break;
  }

  assert.equal(child.exitCode, null);
  assert.equal(stdout, "");
  assert.equal(stderr.match(/Provisional finding · publisher:repair/g)?.length, 1);
  gate.end();
  const [, signal] = await finished;
  assert.equal(signal, null);

  const results = JSON.parse(stdout);
  assert.equal(results.find((result) => result.id === "publisher:repair")?.status, "SUPERSEDED");
  assert.equal(results.find((result) => result.id === "publisher:gated")?.status, "PASS");
  assert.doesNotMatch(stdout, privateText);
  assert.ok((await readdir(timingDirectory)).every((name) => !name.endsWith(".progress")));
  const finalTimings = run("timings", "--reporter", "json");
  assert.equal(finalTimings.status, 0, finalTimings.stderr);
  assert.equal(
    JSON.parse(finalTimings.stdout)[0].checks.find((check) => check.id === "publisher:repair")?.status,
    "FAIL",
  );
  assert.doesNotMatch(finalTimings.stdout, privateText);
});
