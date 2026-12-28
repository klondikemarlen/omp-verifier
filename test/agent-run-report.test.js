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
  const text = process.argv[1].repeat(Number(process.argv[3]));
  const report = { text, styles: [] };
  const key = process.argv[2];
  const update = text ? { preview: report, expanded: report } : null;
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
  return execute(process.execPath, args, { cwd: packageRoot, env });
}

async function sendReport(agentDir, call, text, key, copies = 1) {
  const { stdout } = await runInTerminal(agentDir, call, sender, text, key, String(copies));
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
  const repeat = await sendReport(agentDir, firstCall.toolCallId, "FAIL current finding\nDuration  2 ms", key);
  events.get("tool_execution_end")(firstCall);
  await events.get("tool_call")(secondCall, context);
  await sendReport(agentDir, secondCall.toolCallId, "BLOCKED second commit", otherKey);
  events.get("tool_execution_end")(secondCall);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(original, "retained");
  assert.equal(repeat, "retained");
  assert.deepEqual(panels, [["FAIL current finding\nDuration  2 ms", "BLOCKED second commit"]]);
});

test("when a rerun exceeds the socket limit, Bash keeps the result and the panel drops the stale finding", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "large-output" };
  const key = "a".repeat(64);
  const otherKey = "b".repeat(64);
  await events.get("tool_call")(call, context);
  const original = await sendReport(agentDir, call.toolCallId, "FAIL old finding", key);
  await sendReport(agentDir, call.toolCallId, "BLOCKED other check", otherKey);

  // Act
  const delivery = await sendReport(agentDir, call.toolCallId, "FAIL new finding", key, 100000);
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(original, "retained");
  assert.equal(delivery, "fallback");
  assert.deepEqual(panels, [["BLOCKED other check"]]);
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
    const onDemandReport = { tier: "quality", startedAt: performance.now(), labels: new Map() };
    const options = { onDemandReport, failuresOnly: true, reporter: "text" };
    await writeFinalResults(JSON.parse(process.argv[1]), options);
    await writeFinalResults([JSON.parse(process.argv[2])], options);
  `;

  // Act
  await events.get("tool_call")(call, context);
  await runInTerminal(agentDir, call.toolCallId, script, JSON.stringify(results), JSON.stringify(repaired));
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(panels.length, 1);
  assert.equal(panels[0].length, 2);
  assert.match(panels[0][0], /Second file error/);
  assert.match(panels[0][1], /Formatting error/);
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
    const onDemandReport = { collection, startedAt: performance.now(), labels: new Map() };
    await writeFinalResults(JSON.parse(process.argv[1]), { onDemandReport, failuresOnly: true, reporter: "text" });
  `;

  // Act
  await events.get("tool_call")(call, context);
  const execution = runInTerminal(agentDir, call.toolCallId, script, JSON.stringify(results));
  await assert.rejects(execution, { code: 1 });
  events.get("tool_execution_end")(call);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(panels.length, 1);
  assert.equal(panels[0].length, 1);
  assert.match(panels[0][0], /Undefined name/);
  assert.doesNotMatch(panels[0][0], /Clean/);
  assert.deepEqual(panels[0][0].match(/2 of 2 tracked files/g), ["2 of 2 tracked files"]);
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
