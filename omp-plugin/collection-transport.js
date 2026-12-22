import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

const COLLECTION_PROGRESS_PREFIX = "omp-verifier-progress ";

export function collectionRelay() {
  if (process.env.OMP_VERIFIER_COLLECTION_PROGRESS !== "1") return;
  return (lines, advanced = true) =>
    process.stderr.write(`${COLLECTION_PROGRESS_PREFIX}${JSON.stringify({ lines, advanced })}\n`);
}

export async function executeCollection(args, cwd, env, { onProgress, signal: session }) {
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
  // A full review can take ten minutes. Bound inactivity, not the number of files.
  const idle = setTimeout(stop, 20 * 60_000);
  session.addEventListener("abort", stop, { once: true });
  const maxReportBytes = 16 * 1024 * 1024;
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
      if (stderr.length < 64_000) stderr += `${line.slice(0, 64_000 - stderr.length)}\n`;
      return;
    }
    if (stopping) return;
    let frame;
    try {
      frame = JSON.parse(line.slice(COLLECTION_PROGRESS_PREFIX.length));
    } catch {
      return;
    }
    const lines = frame?.lines;
    if (!Array.isArray(lines) || !lines.every((value) => typeof value === "string")) return;
    if (frame.advanced) idle.refresh();
    onProgress?.(lines);
  });

  try {
    const [code, signal] = await once(child, "close");
    if (session.aborted) throw Object.assign(new Error("Session ended"), { signal: "SIGTERM" });
    if (stopping) throw new Error("No check advanced for 20 minutes. Rerun the same command to resume.");
    if (signal) throw Object.assign(new Error(`Verification stopped by ${signal}`), { signal });
    if (bytes > maxReportBytes) throw new Error("Report exceeds 16 MiB. Rerun in the CLI for the complete report.");
    if (code !== 0) throw Object.assign(new Error(`Verification exited with code ${code}`), { code, stdout, stderr });
    return { stdout };
  } finally {
    clearTimeout(idle);
    clearTimeout(force);
    session.removeEventListener("abort", stop);
  }
}
