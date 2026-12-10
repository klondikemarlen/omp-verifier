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
    startedAt: sequence,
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

test("an empty workspace reports no observed attempts without creating history", async t => {
  const { cwd, historyDirectory } = await historyFixture(t);

  const report = await readRuleAttemptReport(cwd);

  assert.deepEqual(report, { observedAttempts: 0, rules: [] });
  assert.equal(formatRuleAttemptReport(report), "No rule attempts recorded for this workspace.");
  await assert.rejects(stat(historyDirectory), { code: "ENOENT" });
});

test("rule analytics group retries and separate requests by rule with explicit token coverage", async t => {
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

  const report = await readRuleAttemptReport(cwd);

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
  assert.match(output, /4\/10 measured; 6 unknown\n +Tokens \(measured only\): input 124, output 21, cache read 69, cache write 36/);
  assert.match(output, /0\/1 measured; 1 unknown$/);
});

test("component totals retain precision beyond the safe integer range", async t => {
  const { cwd } = await historyFixture(t);
  await saveRuleAttempt(cwd, attempt(1, {
    usage: { input: Number.MAX_SAFE_INTEGER, output: 1, cacheRead: 0, cacheWrite: 0 },
  }));
  await saveRuleAttempt(cwd, attempt(2, {
    usage: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 },
  }));

  const { rules: [rule] } = await readRuleAttemptReport(cwd);

  assert.deepEqual(rule.usage.totals, { input: "9007199254740993", output: 1, cacheRead: 0, cacheWrite: 0 });
});

test("history persists only approved fields in private records scoped to the canonical workspace", async t => {
  const { root, cwd, historyDirectory } = await historyFixture(t);
  const otherCwd = join(root, "other-checkout");
  const cwdAlias = join(root, "checkout-alias");
  await mkdir(otherCwd);
  await symlink(cwd, cwdAlias);
  const usage = { input: 10, output: 4, cacheRead: 1, cacheWrite: 2 };
  const observation = attempt(1, { usage });
  await saveRuleAttempt(cwd, {
    ...observation,
    workspace: cwd,
    prompt: "private prompt",
    output: "private evidence",
    model: "private model",
    usage: { ...usage, providerData: "private token metadata" },
  });
  const [filename] = await readdir(historyDirectory);
  const recordPath = join(historyDirectory, filename);
  assert.doesNotMatch(filename, /private-checkout/);
  assert.equal((await stat(historyDirectory)).mode & 0o077, 0);
  assert.equal((await stat(recordPath)).mode & 0o077, 0);
  assert.deepEqual(JSON.parse(await readFile(recordPath, "utf8")), observation);

  const otherObservation = attempt(1, { checkId: "verifier:other-workspace" });
  await saveRuleAttempt(otherCwd, otherObservation);

  assert.deepEqual(await readRuleAttempts(cwdAlias), [observation]);
  assert.deepEqual(await readRuleAttempts(otherCwd), [otherObservation]);
  const report = await readRuleAttemptReport(cwd);
  const reportText = formatRuleAttemptReport(report);
  assert.doesNotMatch(`${JSON.stringify(report)}\n${reportText}`, /private|other-workspace|00000000-0000-4000-8000-/);
});

test("storage rejects unsafe identifiers and invalid numeric measurements instead of retaining them", async t => {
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

  for (const fields of invalidRecords) {
    await assert.rejects(saveRuleAttempt(cwd, attempt(1, fields)), /Invalid verifier rule attempt/);
  }
  assert.deepEqual(await readRuleAttempts(cwd), []);
});

test("reading history rejects non-private records, indirect paths, and invalid record identity", async t => {
  const { root, cwd, historyDirectory } = await historyFixture(t);
  await saveRuleAttempt(cwd, attempt(1));
  const [filename] = await readdir(historyDirectory);
  const recordPath = join(historyDirectory, filename);

  await chmod(recordPath, 0o644);
  await assert.rejects(readRuleAttemptReport(cwd), /not privately owned/);
  await chmod(recordPath, 0o600);

  const targetPath = join(root, "elsewhere.json");
  await rename(recordPath, targetPath);
  await symlink(targetPath, recordPath);
  await assert.rejects(readRuleAttemptReport(cwd), { code: "ELOOP" });
  await rm(recordPath);
  await rename(targetPath, recordPath);

  await writeFile(recordPath, " ".repeat(1025));
  await assert.rejects(readRuleAttemptReport(cwd), /exceeds its size limit/);
  await writeFile(recordPath, JSON.stringify(attempt(2)));
  await assert.rejects(readRuleAttemptReport(cwd), /does not match its record name/);
});

test("retention prunes the oldest attempts at workspace and global limits", async t => {
  const { root, cwd, historyDirectory } = await historyFixture(t);
  for (let sequence = 1; sequence <= 52; sequence++) {
    await saveRuleAttempt(cwd, attempt(sequence));
  }
  assert.equal((await readdir(historyDirectory)).length, 50);
  const workspaceAttempts = await readRuleAttempts(cwd);
  assert.equal(workspaceAttempts[0].startedAt, 52);
  assert.equal(workspaceAttempts.at(-1).startedAt, 3);

  let sequence = 53;
  for (let workspace = 1; workspace <= 10; workspace++) {
    const otherCwd = join(root, `checkout-${workspace}`);
    await mkdir(otherCwd);
    for (let count = 0; count < 46; count++) {
      await saveRuleAttempt(otherCwd, attempt(sequence++));
    }
  }

  assert.equal((await readdir(historyDirectory)).length, 500);
  const globallyRetained = await readRuleAttempts(cwd);
  assert.equal(globallyRetained.length, 40);
  assert.equal(globallyRetained[0].startedAt, 52);
  assert.equal(globallyRetained.at(-1).startedAt, 13);
});
