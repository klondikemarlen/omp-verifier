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
  const repeatKey = process.argv[2];
  const retained = await publishAgentReport({ preview: report, expanded: report, repeatKey });
  process.stdout.write(retained ? "retained" : "fallback");
`;
const packageRoot = fileURLToPath(new URL("../", import.meta.url));

async function terminal(t) {
  const agentDir = await mkdtemp(join(tmpdir(), "verifier-agent-report-"));
  const events = new Map();
  const panels = [];
  registerAgentReports({ on: (event, handler) => events.set(event, handler) }, agentDir, (reports) => {
    panels.push(reports.map(({ expanded, runs }) => [expanded.text, runs]));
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

async function sendReport(agentDir, call, text, repeatKey = "") {
  const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", sender, text, repeatKey], {
    cwd: packageRoot,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      OMP_BASH_SESSION: `turn-fixture@${process.pid}`,
      PI_TOOL_CALL_ID: call,
    },
  });
  return stdout;
}

test("when Bash verification returns multiple actionable results, the turn publishes one panel", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const firstCall = { toolName: "bash", toolCallId: "failed-check" };
  const secondCall = { toolName: "bash", toolCallId: "blocked-check" };

  // Act
  await events.get("tool_call")(firstCall, context);
  const repeatKey = "a".repeat(64);
  const original = await sendReport(agentDir, firstCall.toolCallId, "FAIL first commit\nDuration  1 ms", repeatKey);
  const repeat = await sendReport(agentDir, firstCall.toolCallId, "FAIL first commit\nDuration  2 ms", repeatKey);
  events.get("tool_execution_end")(firstCall);
  await events.get("tool_call")(secondCall, context);
  await sendReport(agentDir, secondCall.toolCallId, "BLOCKED second commit");
  events.get("tool_execution_end")(secondCall);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(original, "retained");
  assert.equal(repeat, "retained");
  assert.deepEqual(panels, [
    [
      ["FAIL first commit\nDuration  1 ms", 2],
      ["BLOCKED second commit", 1],
    ],
  ]);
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
  const late = await sendReport(agentDir, backgroundCall.toolCallId, "BLOCKED earlier background job");
  await sendReport(agentDir, nextCall.toolCallId, "FAIL new turn");
  events.get("tool_execution_end")(nextCall);
  events.get("agent_end")({}, context);
  await waitForImmediate();

  // Assert
  assert.equal(late, "fallback");
  assert.deepEqual(panels, [[["FAIL new turn", 1]]]);
});

test("when a session switches during the end-of-turn redraw, the old panel is not delivered", async (t) => {
  // Arrange
  const { agentDir, events, context, panels } = await terminal(t);
  const call = { toolName: "bash", toolCallId: "departing-session" };
  await events.get("tool_call")(call, context);
  await sendReport(agentDir, call.toolCallId, "FAIL departing session");
  events.get("tool_execution_end")(call);

  // Act
  events.get("agent_end")({}, context);
  events.get("session_switch")();
  await waitForImmediate();

  // Assert
  assert.deepEqual(panels, []);
});
