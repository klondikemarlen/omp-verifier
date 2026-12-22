import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { formatRuleAttemptReport, readRuleAttemptReport } from "#root/omp-plugin/rule-attempt-report.js";
import { readRuleAttempts, saveRuleAttempt } from "#root/omp-plugin/timing-history.js";

function uuid(number) {
  return `00000000-0000-4000-8000-${number.toString(16).padStart(12, "0")}`;
}

function attempt(sequence, overrides = {}) {
  return {
    attemptId: uuid(sequence),
    requestId: uuid(1000 + Math.floor(sequence / 2)),
    checkId: "verifier:source-review",
    startedAt: Date.now() - sequence,
    durationMs: 10,
    status: "PASS",
    usage: null,
    ...overrides,
  };
}

async function historyFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-rule-attempts-"));
  const cwd = join(root, "private-checkout");
  const agentDirectory = join(root, "agent");
  const historyDirectory = join(agentDirectory, "verifier", "timings", "rule-attempts");
  const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDirectory;
  t.after(async () => {
    if (previousAgentDirectory === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
    }
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(cwd);
  return { root, cwd, historyDirectory };
}

test("when a workspace has no attempt history, the report is empty and no history is created", async (t) => {
  // Arrange
  const { cwd, historyDirectory } = await historyFixture(t);

  // Act
  const report = await readRuleAttemptReport(cwd);

  // Assert
  assert.deepEqual(report, { observedAttempts: 0, rules: [] });
  assert.equal(formatRuleAttemptReport(report), "No rule attempts recorded for this workspace.");
  await assert.rejects(stat(historyDirectory), { code: "ENOENT" });
});

test("when attempts span retries and separate requests, analytics group them by rule and distinguish measured from unknown usage", async (t) => {
  // Arrange
  const { cwd } = await historyFixture(t);
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const observations = [
    { durationMs: 30, status: "PASS", usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 20 } },
    { durationMs: 11, status: "ERROR" },
    { durationMs: 55, status: "BLOCKED", usage: zeroUsage },
    { durationMs: 6, status: "FAIL", usage: { input: 20, output: 5, cacheRead: 17, cacheWrite: 15 } },
    { durationMs: 1, status: "SUPERSEDED" },
    { durationMs: 8, status: "PASS" },
    { durationMs: 90, status: "ERROR", usage: { input: 4, output: 6, cacheRead: 2, cacheWrite: 1 } },
    { durationMs: 3, status: "BLOCKED" },
    { durationMs: 13, status: "FAIL" },
    { durationMs: 2, status: "SUPERSEDED" },
  ];
  for (const [sequence, observation] of observations.entries()) {
    await saveRuleAttempt(cwd, attempt(sequence, observation));
  }
  await saveRuleAttempt(cwd, attempt(20, { checkId: "verifier:alpha-rule", durationMs: 0, usage: zeroUsage }));
  await saveRuleAttempt(cwd, attempt(21, { checkId: "verifier:unknown-usage", status: "ERROR" }));

  // Act
  const report = await readRuleAttemptReport(cwd);

  // Assert
  assert.deepEqual(report, {
    observedAttempts: 12,
    rules: [
      {
        checkId: "verifier:alpha-rule",
        observedAttempts: 1,
        outcomes: { PASS: 1, FAIL: 0, BLOCKED: 0, SUPERSEDED: 0, ERROR: 0 },
        durationMs: { min: 0, p50: 0, p90: 0, max: 0 },
        usage: { measuredAttempts: 1, unknownAttempts: 0, totals: zeroUsage },
      },
      {
        checkId: "verifier:source-review",
        observedAttempts: 10,
        outcomes: { PASS: 2, FAIL: 2, BLOCKED: 2, SUPERSEDED: 2, ERROR: 2 },
        durationMs: { min: 1, p50: 8, p90: 55, max: 90 },
        usage: {
          measuredAttempts: 4,
          unknownAttempts: 6,
          totals: { input: 124, output: 21, cacheRead: 69, cacheWrite: 36 },
        },
      },
      {
        checkId: "verifier:unknown-usage",
        observedAttempts: 1,
        outcomes: { PASS: 0, FAIL: 0, BLOCKED: 0, SUPERSEDED: 0, ERROR: 1 },
        durationMs: { min: 10, p50: 10, p90: 10, max: 10 },
        usage: { measuredAttempts: 0, unknownAttempts: 1, totals: null },
      },
    ],
  });
  const output = formatRuleAttemptReport(report);
  assert.match(output, /Duration \(ms\): min 1, p50 8, p90 55, max 90/);
  assert.match(
    output,
    /4\/10 measured; 6 unknown\n +Tokens \(measured only\): input 124, output 21, cache read 69, cache write 36/,
  );
  assert.match(output, /0\/1 measured; 1 unknown$/);
});

test("when a token component total exceeds the safe integer range, the report preserves its exact value", async (t) => {
  // Arrange
  const { cwd } = await historyFixture(t);
  await saveRuleAttempt(
    cwd,
    attempt(1, {
      usage: { input: Number.MAX_SAFE_INTEGER, output: 1, cacheRead: 0, cacheWrite: 0 },
    }),
  );
  await saveRuleAttempt(
    cwd,
    attempt(2, {
      usage: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  );

  // Act
  const {
    rules: [rule],
  } = await readRuleAttemptReport(cwd);

  // Assert
  assert.deepEqual(rule.usage.totals, { input: "9007199254740993", output: 1, cacheRead: 0, cacheWrite: 0 });
});

test("when attempts include sensitive extra fields or come from different workspaces, history keeps only approved fields in private records per canonical workspace", async (t) => {
  // Arrange
  const { root, cwd, historyDirectory } = await historyFixture(t);
  const otherCwd = join(root, "other-checkout");
  const cwdAlias = join(root, "checkout-alias");
  await mkdir(otherCwd);
  await symlink(cwd, cwdAlias);
  const usage = { input: 10, output: 4, cacheRead: 1, cacheWrite: 2 };
  const observation = attempt(1, { usage });

  // Act
  await saveRuleAttempt(cwd, {
    ...observation,
    workspace: cwd,
    prompt: "private prompt",
    output: "private evidence",
    model: "private model",
    usage: { ...usage, providerData: "private token metadata" },
  });

  // Assert
  const recordPath = join(historyDirectory, "rule-attempts.sqlite");
  assert.deepEqual(await readdir(historyDirectory), ["rule-attempts.sqlite"]);
  assert.equal((await stat(recordPath)).mode & 0o077, 0);
  assert.equal((await stat(historyDirectory)).mode & 0o077, 0);
  const storedBytes = await readFile(recordPath);
  assert.equal(storedBytes.subarray(0, 16).toString(), "SQLite format 3\0");
  assert.doesNotMatch(
    storedBytes.toString(),
    /private-checkout|private prompt|private evidence|private model|private token metadata/,
  );

  // Arrange
  const otherObservation = attempt(1, { checkId: "verifier:other-workspace" });

  // Act
  await saveRuleAttempt(otherCwd, otherObservation);

  // Assert
  assert.deepEqual(await readRuleAttempts(cwdAlias), [observation]);
  assert.deepEqual(await readRuleAttempts(otherCwd), [otherObservation]);
  const report = await readRuleAttemptReport(cwd);
  const reportText = formatRuleAttemptReport(report);
  assert.doesNotMatch(`${JSON.stringify(report)}\n${reportText}`, /private|other-workspace|00000000-0000-4000-8000-/);
});

test("when an attempt has unsafe identifiers or invalid measurements, storage rejects it without retaining it", async (t) => {
  // Arrange
  const { cwd } = await historyFixture(t);
  const usage = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };
  const invalidRecords = [
    { attemptId: "../private-path" },
    { requestId: "opaque-unvalidated-request" },
    { checkId: "verifier:../private-path" },
    { status: "PENDING" },
    { startedAt: -1 },
    { durationMs: null },
    { durationMs: Infinity },
    { usage: undefined },
    { usage: { ...usage, input: -1 } },
    { usage: { ...usage, output: Number.MAX_SAFE_INTEGER + 1 } },
    { usage: { ...usage, cacheRead: 0.5 } },
    { usage: { ...usage, cacheWrite: "1" } },
  ];

  // Act and Assert
  for (const fields of invalidRecords) {
    await assert.rejects(saveRuleAttempt(cwd, attempt(1, fields)), /Invalid verifier rule attempt/);
  }
  assert.deepEqual(await readRuleAttempts(cwd), []);
});

test("when the history database is exposed, symlinked, or damaged, reading the report fails", async (t) => {
  // Arrange
  const { root, cwd, historyDirectory } = await historyFixture(t);
  await saveRuleAttempt(cwd, attempt(1));
  const [filename] = await readdir(historyDirectory);
  const recordPath = join(historyDirectory, filename);
  await chmod(recordPath, 0o644);

  // Act and Assert
  await assert.rejects(readRuleAttemptReport(cwd));

  // Arrange
  await chmod(recordPath, 0o600);
  const targetPath = join(root, "elsewhere.json");
  await rename(recordPath, targetPath);
  await symlink(targetPath, recordPath);

  // Act and Assert
  await assert.rejects(readRuleAttemptReport(cwd));

  // Arrange
  await rm(recordPath);
  await rename(targetPath, recordPath);
  await writeFile(recordPath, "not a database");

  // Act and Assert
  await assert.rejects(readRuleAttemptReport(cwd));
});

test("when more than 50 attempts reach the 90-day age limit, history retains them through the cutoff and later reads exclude them without writing", async (t) => {
  // Arrange
  const { cwd, historyDirectory } = await historyFixture(t);
  const day = 86_400_000;
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now);
  for (let sequence = 1; sequence <= 55; sequence++) {
    await saveRuleAttempt(cwd, attempt(sequence, { startedAt: now }));
  }

  // Act and Assert
  assert.equal((await readRuleAttempts(cwd)).length, 55);

  // Arrange
  const database = join(historyDirectory, "rule-attempts.sqlite");
  const before = await readFile(database);
  clock.mock.mockImplementation(() => now + 90 * day);

  // Act and Assert
  assert.equal((await readRuleAttempts(cwd)).length, 55);

  // Arrange
  clock.mock.mockImplementation(() => now + 90 * day + 1);

  // Act and Assert
  assert.deepEqual(await readRuleAttempts(cwd), []);
  assert.deepEqual(await readFile(database), before);

  // Act
  await saveRuleAttempt(cwd, attempt(56, { startedAt: Date.now() }));
  clock.mock.mockImplementation(() => now);
  const remaining = await readRuleAttempts(cwd);

  // Assert
  assert.deepEqual(
    remaining.map((record) => record.attemptId),
    [uuid(56)],
  );
});
