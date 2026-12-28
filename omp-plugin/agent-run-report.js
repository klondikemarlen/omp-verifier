import { createHash } from "node:crypto";
import { fstatSync } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";

import { privateDirectory } from "#root/bin/runtime/private-directory.mjs";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";

// OMP stamps each Bash invocation with the owning session and process, including background jobs.
function endpoint(root, tag) {
  const key = createHash("sha256").update(tag).digest("hex").slice(0, 24);
  return join(root, `${key}.sock`);
}

const MAX_BYTES = 1_000_000;

// OMP captures Bash output through a pipe. A file, shell pipeline or command
// substitution belongs to the caller, even when it inherits the same tool ID.
export async function directBashOutput() {
  const tag = process.env.OMP_BASH_SESSION;
  const output = fstatSync(1);
  if (!output.isFIFO() || output.ino !== fstatSync(2).ino) return false;
  const pid = tag.split("@").at(-1);
  if (!/^\d+$/.test(pid)) return false;
  const directory = `/proc/${pid}/fd`;
  const descriptors = await readdir(directory);
  for (const fd of descriptors) {
    const target = await readlink(`${directory}/${fd}`).catch(() => undefined);
    if (target === `pipe:[${output.ino}]`) return true;
  }
  return false;
}

export async function publishAgentReport({ preview, expanded, repeatKey }) {
  const { OMP_BASH_SESSION: tag, PI_TOOL_CALL_ID: call } = process.env;
  const { root } = runtimePaths();
  const path = endpoint(root, tag);
  const directory = await lstat(root).catch(() => undefined);
  if (!directory?.isDirectory() || !process.getuid || directory.uid !== process.getuid() || directory.mode & 0o077)
    return;
  const payload = JSON.stringify({ call, preview, expanded, repeatKey });
  if (Buffer.byteLength(payload) > MAX_BYTES) return;

  // Old listeners close without replying. Only a retained report can replace text.
  return new Promise((resolve) => {
    let socket;
    try {
      socket = connect(path);
    } catch {
      resolve();
      return;
    }
    socket.setTimeout(1000, () => socket.destroy());
    socket.on("error", () => socket.destroy());
    socket.once("data", (reply) => resolve(reply.toString() === "1"));
    socket.once("close", () => resolve(false));
    socket.end(payload);
  });
}

function validReport(report) {
  if (typeof report?.text !== "string" || !Array.isArray(report.styles)) return false;
  let cursor = 0;
  for (const style of report.styles) {
    if (!Number.isInteger(style?.start) || !Number.isInteger(style.end)) return false;
    if (style.start < cursor || style.end > report.text.length || style.start >= style.end) return false;
    if (!["success", "error", "warning", "accent", "strong"].includes(style.color)) return false;
    cursor = style.end;
  }
  return true;
}

function receive(socket, deliver) {
  let content = "";
  let bytes = 0;
  socket.setTimeout(2000, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.setEncoding("utf8");
  socket.on("data", (part) => {
    bytes += Buffer.byteLength(part);
    if (bytes > MAX_BYTES) return socket.destroy();
    content += part;
  });
  socket.on("end", () => {
    let message;
    try {
      message = JSON.parse(content);
    } catch {
      return;
    }
    if (validReport(message?.preview) && validReport(message.expanded) && deliver(message, bytes)) {
      socket.end("1");
    }
  });
}

export function registerAgentReports(pi, agentDir, show) {
  const { root } = runtimePaths(agentDir);
  let listener;
  const calls = new Map();
  const pendingPanels = new Set();
  let reports = [];
  const repeated = new Map();
  let reportBytes = 0;
  let omitted = 0;

  function clearTurn() {
    calls.clear();
    reports = [];
    repeated.clear();
    reportBytes = 0;
    omitted = 0;
  }

  function retireJobs(ctx) {
    let running;
    for (const [call, jobs] of calls) {
      if (!jobs) continue;
      running ??= ctx.getAsyncJobSnapshot()?.running ?? [];
      if (!running.some(({ id }) => jobs.includes(id))) calls.delete(call);
    }
  }
  function stop() {
    clearTurn();
    for (const panel of pendingPanels) clearImmediate(panel);
    pendingPanels.clear();
    listener?.close();
    listener = undefined;
  }
  for (const event of ["session_switch", "session_clear", "session_branch", "session_tree", "session_shutdown"]) {
    pi.on(event, stop);
  }
  pi.on("tool_execution_end", ({ toolCallId, toolName, result }) => {
    if (toolName !== "bash" || !calls.has(toolCallId)) return;
    const details = result?.details;
    const jobs = details?.backgroundJobs?.map(({ id }) => id) ?? [];
    if (details?.async?.state === "running") jobs.push(details.async.jobId);
    if (jobs.length) calls.set(toolCallId, jobs);
    else calls.delete(toolCallId);
  });
  pi.on("agent_end", (_event, ctx) => {
    if (ctx.agent?.kind === "sub") return;

    const finishedReports = reports;
    const omittedReports = omitted;
    // Job output after yield stays with its native Bash result, not a later turn's panel.
    clearTurn();
    if (!finishedReports.length) return;
    // Render after OMP finishes the agent_end redraw, not during its transcript replay.
    const panel = setImmediate(() => {
      pendingPanels.delete(panel);
      show(finishedReports, omittedReports);
    });
    pendingPanels.add(panel);
  });
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash" || ctx.mode !== "tui" || ctx.agent?.kind === "sub") return;
    const session = ctx.sessionManager.getSessionId();
    if (!session || !event.toolCallId) return;
    retireJobs(ctx);
    calls.set(event.toolCallId, null);
    if (listener) return;
    const server = createServer((socket) =>
      receive(socket, ({ call, preview, expanded, repeatKey }, bytes) => {
        if (listener !== server) return;
        retireJobs(ctx);
        if (!calls.has(call)) return;
        let key;
        if (typeof repeatKey === "string" && /^[a-f0-9]{64}$/.test(repeatKey)) {
          key = repeatKey;
        }
        const previous = repeated.get(key);
        if (previous) {
          previous.runs++;
          return true;
        }
        if (reportBytes + bytes > MAX_BYTES) {
          omitted++;
          return;
        }
        const report = { preview, expanded, runs: 1 };
        reports.push(report);
        if (key) {
          repeated.set(key, report);
        }
        reportBytes += bytes;
        return true;
      }),
    );
    listener = server;
    server.on("error", () => {
      if (listener === server) stop();
    });
    try {
      await privateDirectory(root);
      if (listener === server) server.listen(endpoint(root, `${session}@${process.pid}`)).unref();
    } catch {
      if (listener === server) stop();
    }
  });
}
