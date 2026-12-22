import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

const COLLECTION_PROGRESS_PREFIX = "omp-verifier-progress ";

export function announceCollection() {
  if (process.env.OMP_VERIFIER_COLLECTION_PROGRESS === "1") {
    process.stderr.write(`${COLLECTION_PROGRESS_PREFIX}{"type":"collection"}\n`);
  }
}

export function collectionRelay() {
  if (process.env.OMP_VERIFIER_COLLECTION_PROGRESS !== "1") return;
  return (lines) => process.stderr.write(`${COLLECTION_PROGRESS_PREFIX}${JSON.stringify({ lines })}\n`);
}

export function collectionObserver(display) {
  if (process.env.OMP_VERIFIER_COLLECTION_PROGRESS !== "1") return display;
  function advance() {
    process.stderr.write(`${COLLECTION_PROGRESS_PREFIX}{"type":"advance"}\n`);
  }
  return {
    start: (plan) => display?.start(plan),
    step(unit) {
      advance();
      display?.step(unit);
    },
    result(result) {
      advance();
      display?.result(result);
    },
    finish: () => display?.finish(),
  };
}

export async function executeNativeRun(args, cwd, env, { onProgress, signal: session }) {
  session.throwIfAborted();
  env.OMP_VERIFIER_COLLECTION_PROGRESS = "1";
  const grouped = process.platform !== "win32";
  const child = spawn("node", args, { cwd, env, detached: grouped, stdio: ["ignore", "pipe", "pipe"] });
  let stopping = false;
  let force;
  function terminate(signal) {
    if (!child.pid) return;
    try {
      if (grouped) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== "ESRCH") child.emit("error", error);
    }
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    terminate("SIGTERM");
    force = setTimeout(() => terminate("SIGKILL"), 5000);
  }
  // Only the CLI knows whether its parsed target is a collection.
  let collection = false;
  let idle = setTimeout(stop, 600_000);
  session.addEventListener("abort", stop, { once: true });
  const maxReportBytes = 16 * 1024 * 1024;
  let diagnosticBytes = 0;
  let bytes = 0;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes <= maxReportBytes) stdout += chunk;
  });

  // Consume widget snapshots immediately. Only diagnostics belong in captured stderr.
  createInterface({ input: child.stderr }).on("line", (line) => {
    if (!line.startsWith(COLLECTION_PROGRESS_PREFIX)) {
      diagnosticBytes += Buffer.byteLength(line) + 1;
      if (diagnosticBytes <= 1_000_000) stderr += `${line}\n`;
      return;
    }
    if (stopping) return;
    let frame;
    try {
      frame = JSON.parse(line.slice(COLLECTION_PROGRESS_PREFIX.length));
    } catch {
      return;
    }
    if (!collection && frame?.type === "collection") {
      collection = true;
      clearTimeout(idle);
      idle = setTimeout(stop, 20 * 60_000);
      return;
    }
    if (collection && frame?.type === "advance") {
      idle.refresh();
      return;
    }
    const lines = frame?.lines;
    if (!Array.isArray(lines) || !lines.every((value) => typeof value === "string")) return;
    onProgress?.(lines);
  });

  try {
    const [code, signal] = await once(child, "close");
    if (session.aborted) throw Object.assign(new Error("Session ended"), { signal: "SIGTERM" });
    if (stopping) {
      const reason = collection ? "No check advanced for 20 minutes." : "Verification exceeded 10 minutes.";
      throw new Error(`${reason} Rerun the same command to resume.`);
    }
    if (signal) throw Object.assign(new Error(`Verification stopped by ${signal}`), { signal });
    if (bytes > (collection ? maxReportBytes : 1_000_000) || diagnosticBytes > 1_000_000) {
      throw new Error("Output exceeds the OMP report limit. Rerun in the CLI for the complete report.");
    }
    if (code !== 0) throw Object.assign(new Error(`Verification exited with code ${code}`), { code, stdout, stderr });
    return { stdout };
  } finally {
    clearTimeout(idle);
    clearTimeout(force);
    // The leader can exit on TERM while a descendant with independent stdio survives.
    if (stopping && grouped) terminate("SIGKILL");
    session.removeEventListener("abort", stop);
  }
}
