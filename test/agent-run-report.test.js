import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { registerAgentReports } from "#root/omp-plugin/agent-run-report.js";

const execute = promisify(execFile);
const sender = `
  import { publishAgentReport } from '#root/omp-plugin/agent-run-report.js';
  const text = process.argv[1];
  const report = { text, styles: [] };
  const key = process.argv[2];
  const update = { preview: report, expanded: report };
  const retained = await publishAgentReport([{ key, report: update }]);
  process.stdout.write(retained ? "retained" : "fallback");
`;
const packageRoot = fileURLToPath(new URL("../", import.meta.url));

async function terminal(t) {
  const agentDir = await mkdtemp(join(tmpdir(), "verifier-agent-report-"));
  const events = new Map();
  const panels = [];
  registerAgentReports({ on: (event, handler) => events.set(event, handler) }, agentDir, (reports) => {
    panels.push(reports.map(({ expanded }) => expanded.text));
  });
  const context = {
    mode: "tui",
    sessionManager: { getSessionId: () => "turn-fixture" },
    getAsyncJobSnapshot: () => ({ running: [{ id: "background" }] }),
  };
  t.after(async () => {
    events.get("session_shutdown")();
    await rm(agentDir, { recursive: true, force: true });
  });
  return { agentDir, events, context, panels };
}

function runInTerminal(agentDir, call, script, ...inputs) {
  const args = ["--input-type=module", "-e", script, ...inputs];
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    OMP_BASH_SESSION: `turn-fixture@${process.pid}`,
    PI_TOOL_CALL_ID: call,
  };
  return execute(process.execPath, args, { cwd: packageRoot, env, maxBuffer: 2_000_000 });
}

async function sendReport(agentDir, call, text, key) {
  const { stdout } = await runInTerminal(agentDir, call, sender, text, key);
  return stdout;
}

test("when Bash verification returns multiple actionable results, the turn publishes one panel", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const firstCall = { toolName: "bash", toolCallId: "failed-check" };
  const secondCall = { toolName: "bash", toolCallId: "blocked-check" };
  const key = "a".repeat(64);
  const otherKey = "b".repeat(64);

  // Act
  await events.get("tool_call")(firstCall, context);
  const original = await sendReport(agentDir, firstCall.toolCallId, "FAIL earlier finding\nDuration  1 ms", key);
  events.get("tool_execution_end")(firstCall);
  await events.get("tool_call")(secondCall, context);
  const repeat = await sendReport(agentDir, secondCall.toolCallId, "FAIL current finding\nDuration  2 ms", key);
  await sendReport(agentDir, secondCall.toolCallId, "BLOCKED second commit", otherKey);
  events.get("tool_execution_end")(secondCall);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(original, "retained");
  assert.equal(repeat, "retained");
  assert.deepEqual(panels, [["FAIL current finding\nDuration  2 ms", "BLOCKED second commit"]]);
});

test("when the same unavailable check runs on two historical revisions, both survive in one agent panel", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "historical" };
  const script = `
    import { writeFinalResults } from "./bin/cli-output.js";
    const results = [{ id: "project:lint", status: "BLOCKED", summary: "Lint provider was unavailable" }];
    for (const digit of ["1", "2"]) {
      const startedAt = performance.now();
      const labels = new Map();
      const commit = digit.repeat(40);
      const onDemandReport = { startedAt, labels, selectedTarget: { commit } };
      await writeFinalResults(results, { onDemandReport, reporter: "text" });
    }
  `;

  // Act
  await events.get("tool_call")(call, context);
  const execution = await runInTerminal(agentDir, call.toolCallId, script).catch((error) => error);
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(execution.code, 1);
  assert.equal(panels.length, 1);
  assert.equal(panels[0].length, 2);
  assert.match(panels[0][0], /^Verifier · Agent checks\nCommit +111111111111[\s\S]*Lint provider was unavailable/);
  assert.match(panels[0][1], /^Verifier · Agent checks\nCommit +222222222222[\s\S]*Lint provider was unavailable/);
});

test("when a rerun exceeds the socket limit, Bash keeps the result and the panel drops the stale finding", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "large-output" };
  const script = `
    import { writeFinalResults } from "./bin/cli-output.js";
    const startedAt = performance.now();
    const labels = new Map();
    const onDemandReport = { tier: "quality", startedAt, labels };
    const options = { onDemandReport, reporter: "text" };
    const lint = { id: "project:lint", status: "FAIL", summary: "Old finding" };
    const other = { id: "project:format", status: "BLOCKED", summary: "Other check" };
    await writeFinalResults([lint, other], options);
    process.stdout.write("\\nRerun:\\n");
    const evidence = "x".repeat(1100000) + "\\nEnd of updated evidence";
    await writeFinalResults([{ ...lint, summary: "New finding", evidence }], options);
  `;

  // Act
  await events.get("tool_call")(call, context);
  const execution = await runInTerminal(agentDir, call.toolCallId, script).catch((error) => error);
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(execution.code, 1);
  const [initial, rerun] = execution.stdout.split("\nRerun:\n");
  assert.match(initial, /Old finding/);
  assert.match(rerun, /^Verifier · Agent checks · Quality[\s\S]*New finding/);
  assert.doesNotMatch(execution.stdout, /Verifier · Manual run/);
  assert.match(rerun, /End of updated evidence/);
  assert.equal(panels.length, 1);
  assert.equal(panels[0].length, 1);
  assert.match(panels[0][0], /Other check/);
  assert.doesNotMatch(panels[0][0], /Old finding/);
});

test("when a failures-only rerun passes, the panel keeps only the unrelated check and file", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "repair" };
  const first = { changedPaths: ["one.js"] };
  const second = { changedPaths: ["two.js"] };
  const lint = { id: "project:lint", status: "FAIL", summary: "Old error", scope: first };
  const results = [
    lint,
    { ...lint, scope: second, summary: "Second file error" },
    { ...lint, id: "project:format", summary: "Formatting error" },
  ];
  const repaired = { ...lint, status: "PASS", summary: "Clean" };
  const script = `
    import { writeFinalResults } from "./bin/cli-output.js";
    const startedAt = performance.now();
    const labels = new Map();
    const onDemandReport = { tier: "quality", startedAt, labels };
    const options = { onDemandReport, failuresOnly: true, reporter: "text" };
    await writeFinalResults(JSON.parse(process.argv[1]), options);
    if (process.argv[2]) {
      const repaired = JSON.parse(process.argv[2]);
      await writeFinalResults([repaired], options);
    }
  `;
  await events.get("tool_call")(call, context);
  const baseline = await runInTerminal(agentDir, call.toolCallId, script, JSON.stringify(results)).catch(
    (error) => error,
  );
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Act
  await events.get("tool_call")(call, context);
  await runInTerminal(agentDir, call.toolCallId, script, JSON.stringify(results), JSON.stringify(repaired));
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(baseline.code, 1);
  assert.equal(panels.length, 2);
  assert.equal(panels[0].length, 3);
  assert.match(panels[0][0], /Old error/);
  assert.match(panels[0][1], /Second file error/);
  assert.match(panels[0][2], /Formatting error/);
  assert.equal(panels[1].length, 2);
  assert.match(panels[1][0], /Second file error/);
  assert.match(panels[1][1], /Formatting error/);
});

test("when a Bash check errors, failures-only shows its recovery in the panel and exits non-success", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "errored-check" };
  const script = `
    import { writeFinalResults } from "./bin/cli-output.js";
    await writeFinalResults([
      { id: "fixture:clean", status: "PASS", summary: "No finding" },
      {
        id: "fixture:crash",
        status: "ERROR",
        summary: "The check process exited unexpectedly.",
        nextCheck: "Fix the check and verify again.",
      },
    ], {
      failuresOnly: true,
      reporter: "json",
      onDemandReport: { startedAt: performance.now(), labels: new Map() },
    });
  `;

  // Act
  await events.get("tool_call")(call, context);
  const execution = await runInTerminal(agentDir, call.toolCallId, script).catch((error) => error);
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(execution.code, 1);
  assert.deepEqual(
    JSON.parse(execution.stdout).map(({ status }) => status),
    ["ERROR"],
  );
  assert.equal(panels.length, 1);
  assert.equal(panels[0].length, 1);
  const [report] = panels[0];
  assert.match(report, /ERROR fixture:crash/);
  assert.match(report, /Fix the check and verify again\./);
  assert.match(report, /Shown {2}1 error \(1\)/);
  assert.doesNotMatch(report, /fixture:clean/);
});

test("when a collection has one failure, its failures-only panel includes both files in coverage", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "collection" };
  const results = [
    { id: "project:lint", status: "PASS", summary: "Clean", collection: { unit: "file", paths: ["one.js"] } },
    { id: "project:lint", status: "FAIL", summary: "Undefined name", collection: { unit: "file", paths: ["two.js"] } },
  ];
  const script = `
    import { writeFinalResults } from "./bin/cli-output.js";
    const collection = { target: "Repository", tracked: 2 };
    const startedAt = performance.now();
    const labels = new Map();
    const onDemandReport = { collection, startedAt, labels };
    await writeFinalResults(JSON.parse(process.argv[1]), { onDemandReport, failuresOnly: true, reporter: "text" });
  `;

  // Act
  await events.get("tool_call")(call, context);
  const execution = await runInTerminal(agentDir, call.toolCallId, script, JSON.stringify(results)).catch(
    (error) => error,
  );
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(execution.code, 1);
  assert.equal(panels.length, 1);
  assert.equal(panels[0].length, 1);
  assert.match(panels[0][0], /Undefined name/);
  assert.doesNotMatch(panels[0][0], /Clean/);
  assert.deepEqual(panels[0][0].match(/2 of 2 tracked files/g), ["2 of 2 tracked files"]);
});

test("when JSON prepares reviews, Bash keeps request handles and the panel shows only the blocker", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "prepare" };
  const pending = {
    id: "project:review",
    status: "PENDING",
    summary: "Awaiting review",
    reviewRequest: { path: "/tmp/review.json" },
  };
  const blocked = { id: "project:lint", status: "BLOCKED", summary: "Missing linter" };
  const script = `
    import { writeFinalResults } from "./bin/cli-output.js";
    const startedAt = performance.now();
    const labels = new Map();
    const onDemandReport = { tier: "quality", startedAt, labels };
    const results = JSON.parse(process.argv[1]);
    await writeFinalResults(results, { onDemandReport, reporter: "json" });
  `;

  // Act
  await events.get("tool_call")(call, context);
  const prepared = await runInTerminal(agentDir, call.toolCallId, script, JSON.stringify([pending]));
  const mixed = await runInTerminal(agentDir, call.toolCallId, script, JSON.stringify([pending, blocked])).catch(
    (error) => error,
  );
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.deepEqual(JSON.parse(prepared.stdout), [pending]);
  assert.equal(mixed.code, 1);
  assert.deepEqual(JSON.parse(mixed.stdout), [pending, blocked]);
  assert.equal(panels.length, 1);
  assert.equal(panels[0].length, 1);
  assert.match(panels[0][0], /Missing linter/);
  assert.doesNotMatch(panels[0][0], /Awaiting review/);
});

test("when a directory named Repository passes, the repo-wide failure survives", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "repository-label" };
  const script = `
    import { writeFinalResults } from "./bin/cli-output.js";
    const collection = { target: "Repository", tracked: 1, repo: true };
    const startedAt = performance.now();
    const labels = new Map();
    const onDemandReport = { collection, startedAt, labels };
    const options = { onDemandReport, reporter: "text" };
    const check = { id: "project:lint", status: "FAIL", summary: "Repo finding" };
    await writeFinalResults([check], options);
    collection.repo = false;
    await writeFinalResults([{ ...check, summary: "Directory finding" }], options);
    if (process.argv[1] === "repair") {
      await writeFinalResults([{ ...check, status: "PASS", summary: "Clean directory" }], options);
    }
  `;
  await events.get("tool_call")(call, context);
  const baseline = await runInTerminal(agentDir, call.toolCallId, script, "baseline").catch((error) => error);
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Act
  await events.get("tool_call")(call, context);
  await runInTerminal(agentDir, call.toolCallId, script, "repair");
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(baseline.code, 1);
  assert.equal(panels.length, 2);
  assert.equal(panels[0].length, 2);
  assert.match(panels[0][0], /Repo finding/);
  assert.match(panels[0][1], /Directory finding/);
  assert.equal(panels[1].length, 1);
  assert.match(panels[1][0], /Repo finding/);
  assert.doesNotMatch(panels[1][0], /Directory finding/);
});

test("when a previous turn's background check finishes late, its report stays out of the new turn's panel", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const backgroundCall = { toolName: "bash", toolCallId: "older-turn" };
  const nextCall = { toolName: "bash", toolCallId: "new-turn" };
  await events.get("tool_call")(backgroundCall, context);
  events.get("tool_execution_end")({
    ...backgroundCall,
    result: { details: { backgroundJobs: [{ id: "background" }] } },
  });
  events.get("agent_end")({}, context);

  // Act
  await events.get("tool_call")(nextCall, context);
  const late = await sendReport(agentDir, backgroundCall.toolCallId, "BLOCKED earlier background job", "a".repeat(64));
  await sendReport(agentDir, nextCall.toolCallId, "FAIL new turn", "b".repeat(64));
  events.get("tool_execution_end")(nextCall);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(late, "fallback");
  assert.deepEqual(panels, [["FAIL new turn"]]);
});

test("when a session switches during the end-of-turn redraw, the old panel is not delivered", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "departing-session" };
  await events.get("tool_call")(call, context);
  await sendReport(agentDir, call.toolCallId, "FAIL departing session", "a".repeat(64));
  events.get("tool_execution_end")(call);

  // Act
  events.get("agent_end")({}, context);
  events.get("session_switch")();
  await waitForImmediate();

  // Assert
  assert.deepEqual(panels, []);
});
