import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { join } from "node:path";

import { privateDirectory } from "#root/bin/runtime/private-directory.mjs";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import { verifierTiers } from "#root/omp-plugin/verifier-mode.js";

// OMP stamps each Bash invocation with the owning session and process, including background jobs.
function endpoint(root, tag) {
  const key = createHash("sha256").update(tag).digest("hex").slice(0, 24);
  return join(root, `${key}.sock`);
}

const MAX_BYTES = 1_000_000;

export async function publishAgentReport(updates) {
  const { OMP_BASH_SESSION: tag, PI_TOOL_CALL_ID: call } = process.env;
  const { root } = runtimePaths();
  const path = endpoint(root, tag);
  const directory = await lstat(root).catch(() => undefined);
  if (!directory?.isDirectory() || !process.getuid || directory.uid !== process.getuid() || directory.mode & 0o077)
    return;
  const payload = JSON.stringify({ call, updates });
  if (Buffer.byteLength(payload) <= MAX_BYTES) {
    return sendPayload(path, payload);
  }

  // Full output stays in Bash. Still retire the previous verdicts, even if
  // the collection has too many keys for a single invalidation message.
  const batchSize = 1000;
  for (let start = 0; start < updates.length; start += batchSize) {
    const batch = updates.slice(start, start + batchSize);
    const removals = batch.map(({ key }) => ({ key, report: null }));
    const removalPayload = JSON.stringify({ call, updates: removals });
    if (Buffer.byteLength(removalPayload) > MAX_BYTES) {
      break;
    }
    const delivered = await sendPayload(path, removalPayload);
    if (!delivered) {
      break;
    }
  }
  return false;
}

function sendPayload(path, payload) {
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

function validUpdate(update) {
  if (typeof update?.key !== "string" || !/^[a-f0-9]{64}$/.test(update.key)) {
    return false;
  }
  if (update.report === null) return true;

  const { target, tier, preview, expanded } = update.report ?? {};
  if (tier !== undefined && !verifierTiers.includes(tier)) {
    return false;
  }
  if (target !== undefined && (typeof target?.key !== "string" || typeof target.label !== "string")) {
    return false;
  }

  return validReport(preview) && validReport(expanded);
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
    if (Array.isArray(message?.updates) && message.updates.every(validUpdate) && deliver(message)) {
      socket.end("1");
    }
  });
}

export function registerAgentReports(pi, agentDir, show) {
  const { root } = runtimePaths(agentDir);
  let listener;
  const calls = new Map();
  const pendingPanels = new Set();
  const reports = new Map();
  let reportBytes = 0;

  function clearTurn() {
    calls.clear();
    reports.clear();
    reportBytes = 0;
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

    const finishedReports = Array.from(reports.values());
    // Job output after yield stays with its native Bash result, not a later turn's panel.
    clearTurn();
    if (!finishedReports.length) return;
    // Render after OMP finishes the agent_end redraw, not during its transcript replay.
    const panel = setImmediate(() => {
      pendingPanels.delete(panel);
      show(finishedReports);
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
      receive(socket, ({ call, updates }) => {
        if (listener !== server) return;
        retireJobs(ctx);
        if (!calls.has(call)) return;
        // Retire all superseded rows before testing capacity. On overflow the
        // entire new batch stays in Bash, never half in each surface.
        const latest = new Map();
        for (const { key, report } of updates) {
          const previous = reports.get(key);
          if (previous) {
            reportBytes -= previous.bytes;
            reports.delete(key);
          }
          latest.set(key, report);
        }
        let bytes = 0;
        for (const report of latest.values()) {
          if (!report) {
            continue;
          }
          report.bytes = Buffer.byteLength(JSON.stringify(report));
          bytes += report.bytes;
        }
        if (reportBytes + bytes > MAX_BYTES) {
          return false;
        }
        for (const [key, report] of latest) {
          if (report) {
            reports.set(key, report);
          }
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
