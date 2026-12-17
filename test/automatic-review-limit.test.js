import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { reserveAutomaticReview } from "#root/omp-plugin/automatic-review-limit.js";

const execute = promisify(execFile);
const dayMs = 24 * 60 * 60 * 1_000;

async function profile(t) {
  const directory = await mkdtemp(join(tmpdir(), "omp-verifier-admission-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function reserveInFreshProcess(agentDir) {
  const module = import.meta.resolve("#root/omp-plugin/automatic-review-limit.js");
  const { stdout } = await execute(process.execPath, [
    "--input-type=module",
    "-e",
    `
      import { reserveAutomaticReview } from ${JSON.stringify(module)};
      const retryAt = await reserveAutomaticReview(process.argv[1], new AbortController().signal);
      console.log(JSON.stringify(retryAt ?? null));
    `,
    agentDir,
  ]);
  return JSON.parse(stdout);
}

test("when two processes compete for the final profile slot, admits only one and retains the cap after restart", async (t) => {
  // Arrange
  const agentDir = await profile(t);
  const { signal } = new AbortController();
  const before = Date.now();
  for (let i = 0; i < 9; i++) await reserveAutomaticReview(agentDir, signal);
  const after = Date.now();

  // Act
  const attempts = await Promise.all([reserveInFreshProcess(agentDir), reserveInFreshProcess(agentDir)]);
  const retryAt = await reserveInFreshProcess(agentDir);

  // Assert
  assert.deepEqual(
    attempts.filter((result) => result === null),
    [null],
  );
  assert.ok(retryAt >= before + dayMs && retryAt <= after + dayMs);
  assert.deepEqual(
    attempts.filter((result) => result !== null),
    [retryAt],
  );
});

test("when the oldest submission expires, admits the next review but keeps newer submissions counted", async (t) => {
  // Arrange
  const agentDir = await profile(t);
  const { signal } = new AbortController();
  await reserveAutomaticReview(agentDir, signal);
  const now = Date.now();
  const recent = now - 1_000;
  const history = join(agentDir, "verifier", "automatic-review", "submissions.json");
  await writeFile(history, JSON.stringify([now - dayMs, ...Array(9).fill(recent)]));

  // Act
  const resumed = await reserveInFreshProcess(agentDir);
  const next = await reserveInFreshProcess(agentDir);

  // Assert
  assert.equal(resumed, null);
  assert.equal(next, recent + dayMs);
});

test("when submission history cannot be trusted, does not grant a fresh allowance", async (t) => {
  // Arrange
  const agentDir = await profile(t);
  const { signal } = new AbortController();
  await reserveAutomaticReview(agentDir, signal);
  await writeFile(join(agentDir, "verifier", "automatic-review", "submissions.json"), '["unknown"]');

  // Act and Assert
  await assert.rejects(reserveAutomaticReview(agentDir, signal), /Invalid automatic model review submission history/);
});
