import { join } from "node:path";

import { atomicJson, readJson, withRuntimeLock } from "#root/bin/omp-verifier-runtime.mjs";

const MAX_SUBMISSIONS = 10;
const WINDOW_MS = 24 * 60 * 60 * 1_000;

export function reserveAutomaticReview(agentDir, signal) {
  const directory = join(agentDir, "verifier", "automatic-review");
  const path = join(directory, "submissions.json");
  return withRuntimeLock(directory, async () => {
    const submissions = await readSubmissions(path);
    const now = Date.now();
    const active = submissions.filter((at) => at > now - WINDOW_MS);
    signal.throwIfAborted();
    if (active.length === MAX_SUBMISSIONS) return Math.min(...active) + WINDOW_MS;

    active.push(now);
    await atomicJson(path, active);
  });
}

async function readSubmissions(path) {
  let submissions;
  try {
    submissions = await readJson(path);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  if (
    !Array.isArray(submissions) ||
    submissions.length > MAX_SUBMISSIONS ||
    submissions.some((at) => !Number.isSafeInteger(at) || at <= 0)
  ) {
    throw new Error("Invalid automatic model review submission history");
  }
  return submissions;
}
