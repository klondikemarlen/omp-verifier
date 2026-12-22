import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

const COLLECTION_PROGRESS_PREFIX = "omp-verifier-progress ";

export function collectionRelay() {
  if (process.env.OMP_VERIFIER_COLLECTION_PROGRESS !== "1") return;
  return (lines) => process.stderr.write(`${COLLECTION_PROGRESS_PREFIX}${JSON.stringify(lines)}\n`);
}

export async function executeCollection(args, cwd, env, onProgress) {
  if (onProgress) env.OMP_VERIFIER_COLLECTION_PROGRESS = "1";
  const child = spawn("node", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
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
    let lines;
    try {
      lines = JSON.parse(line.slice(COLLECTION_PROGRESS_PREFIX.length));
    } catch {
      return;
    }
    if (Array.isArray(lines) && lines.every((value) => typeof value === "string")) onProgress?.(lines);
  });

  const [code, signal] = await once(child, "close");
  if (signal) throw Object.assign(new Error(`Verification stopped by ${signal}`), { signal });
  if (bytes > maxReportBytes) throw new Error("Report exceeds 16 MiB. Rerun in the CLI for the complete report.");
  if (code !== 0) throw Object.assign(new Error(`Verification exited with code ${code}`), { code, stdout, stderr });
  return { stdout };
}
