import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { registerAutomaticBudget } from "#root/omp-plugin/automatic-budget.js";
import { runAutomaticModelReview } from "#root/omp-plugin/automatic-model-review.js";
import { discoverAutomaticVerification } from "#root/omp-plugin/verification-catalog.js";
import { verifierModeCommand, verifierTierCommand } from "#root/omp-plugin/verifier-mode.js";
import { projectFixture } from "./project-lint-fixture.js";

async function until(read, widgets) {
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  assert.fail(`Automatic review did not reach the expected state: ${JSON.stringify(widgets)}`);
}

async function automaticReviewFixture(t, { checks, respondToPrompt = () => undefined, fileFinding }) {
  const cwd = await projectFixture(t);
  const state = join(cwd, "node_modules");
  const agentDir = join(state, "profile");
  const packageDirectory = join(state, "plugins", "node_modules");
  const provider = join(packageDirectory, "publisher");
  const file = join(cwd, "answer.txt");
  const calls = join(state, "calls");
  const waiting = join(state, "worker-waiting");
  const release = join(state, "release-worker");
  const handshakeCompleted = join(state, "worker-handshake-completed");
  await mkdir(provider, { recursive: true });
  await writeFile(release, "");
  await writeFile(join(cwd, ".gitignore"), "node_modules/\n");
  await writeFile(join(provider, "index.js"), "");
  await writeFile(join(provider, "standard.md"), "An answer should document its value.\n");
  for (const { id, entry } of checks) {
    if (entry) {
      await writeFile(join(provider, entry), `console.log(${JSON.stringify(JSON.stringify(fileFinding))});\n`);
      continue;
    }
    await writeFile(
      join(provider, `${id.split(":")[1]}.json`),
      JSON.stringify({
        version: 1,
        standardId: id,
        source: "./standard.md",
        gold: `Explain the value for ${id}.`,
        requiredContext: ["changed-code"],
        rubric: [{ id: "value", question: "Is the value explained?" }],
      }),
    );
  }
  await writeFile(
    join(provider, "package.json"),
    JSON.stringify({
      name: "publisher",
      omp: {
        extensions: ["./index.js"],
        verifications: checks.map((check) => ({
          pathTriggers: ["**/*.txt"],
          ...check,
          label: check.id,
          description: "Assess a documented answer.",
          ...(check.entry ? {} : { mode: "agentic", contract: `./${check.id.split(":")[1]}.json` }),
        })),
      },
    }),
  );

  const worker = join(state, "omp");
  await writeFile(
    worker,
    `#!${process.execPath}
const fs = require('node:fs');
const readline = require('node:readline');
const calls = ${JSON.stringify(calls)};
const respondToPrompt = (${respondToPrompt});
let assessment;
process.on('SIGTERM', () => {
  fs.appendFileSync(calls, 'cancelled\\n');
  process.exit(0);
});
for (const flag of ['--no-tools', '--no-skills', '--no-context-files', '--no-session', '--model=fixture/quick:low']) {
  if (!process.argv.includes(flag)) process.exit(42);
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { type, id, message } = JSON.parse(line);
  const reply = data => console.log(JSON.stringify({ type: 'response', id, success: true, data }));
  if (type === 'get_state') reply({ model: { provider: 'fixture', id: 'quick' }, configuredThinkingLevel: 'low', dumpTools: [] });
  if (type === 'set_event_filter') {
    if (fs.existsSync(${JSON.stringify(release)})) return reply();
    fs.writeFileSync(${JSON.stringify(waiting)}, 'ready');
    const gate = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(release)})) return;
      clearInterval(gate);
      fs.writeFileSync(${JSON.stringify(handshakeCompleted)}, 'ready');
      reply();
    }, 10);
  }
  if (type === 'prompt') {
    fs.appendFileSync(calls, 'prompt received\\n');
    const packet = JSON.parse(message.slice(message.indexOf('\\n') + 1));
    const record = packet.context.changedCode.find(({path}) => path === 'answer.txt');
    const quote = record.content.split('\\n')[0];
    fs.appendFileSync(calls, packet.standard.gold + '\\n');
    const response = respondToPrompt({ id, quote, gold: packet.standard.gold });
    if (response === null) return;
    if (response !== undefined) return console.log(JSON.stringify(response));
    assessment = {
      requestId: packet.requestId, status: 'FAIL', summary: quote, rationale: 'The value is unexplained.',
      citations: [{ path: 'answer.txt', line: 1, quote }],
      findings: [{ path: 'answer.txt', summary: 'Explain the answer.' }],
    };
    console.log(JSON.stringify({ type: 'prompt_result', id, status: 'completed', agentInvoked: true, sessionSettled: true }));
  }
  if (type === 'get_last_assistant_text') reply({ text: JSON.stringify(assessment) });
});
`,
  );
  await chmod(worker, 0o700);
  const originalPath = process.env.PATH;
  process.env.PATH = `${dirname(worker)}${delimiter}${originalPath}`;
  t.after(() => {
    process.env.PATH = originalPath;
  });

  const widgets = [];
  const reports = [];
  const events = new Map();
  registerAutomaticBudget(
    {
      on: (name, hook) => events.set(name, hook),
      sendMessage: (message) => reports.push(message.content),
    },
    agentDir,
  );
  t.after(() => events.get("session_shutdown")());
  const ctx = {
    cwd,
    mode: "tui",
    agent: { kind: "main" },
    models: { resolve: (selector) => (selector === "@smol" ? { provider: "fixture", id: "quick" } : undefined) },
    ui: { setWidget: (_id, lines) => widgets.push(lines) },
  };
  return {
    agentDir,
    cwd,
    file,
    widgets,
    reports,
    holdHandshake: () => unlink(release),
    waitForHandshake: () => until(() => readFile(waiting, "utf8").catch(() => undefined), widgets),
    releaseHandshake: () => writeFile(release, ""),
    waitForHandshakeCompletion: () => until(() => readFile(handshakeCompleted, "utf8").catch(() => undefined), widgets),
    waitForReviewToClear: () => until(() => widgets.at(-1) === undefined, widgets),
    async startQualityReview(canShareEvidence) {
      const { selections } = await discoverAutomaticVerification({
        repositoryRoot: cwd,
        changedPaths: ["answer.txt"],
        packageDirectory,
        includePathlessFileChecks: true,
      });
      return runAutomaticModelReview({
        repositoryRoot: cwd,
        tier: "quality",
        selections,
        resolveModel: () => ctx.models.resolve("@smol"),
        canShareEvidence,
        signal: new AbortController().signal,
        onStart() {},
      });
    },
    async setMode(tier, model = false) {
      await verifierTierCommand([tier], agentDir);
      await verifierModeCommand(
        ["automatic", "--allow-project-tools", ...(model ? ["--allow-model-review"] : [])],
        agentDir,
      );
    },
    async edit(value) {
      await events.get("before_agent_start")({ reason: "prompt" }, ctx);
      await writeFile(file, `${value}\n`);
      events.get("agent_end")({}, ctx);
    },
    calls: () =>
      readFile(calls, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      }),
  };
}

test("when Balanced consents to model review, only the first eligible low-cost check runs after an edit", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:expensive", cost: "high" },
      { id: "publisher:manual", cost: "low", recommendedUse: "manual" },
      { id: "publisher:unlabeled" },
      { id: "publisher:quick", cost: "low" },
      { id: "publisher:second", cost: "low" },
    ],
  });
  await project.setMode("budget");

  // Act
  await project.edit("Budget answer");
  await until(
    () => project.widgets.some((lines) => lines?.[0].startsWith("RUN")) && project.widgets.at(-1) === undefined,
    project.widgets,
  );
  const afterBudget = await project.calls();
  await project.setMode("balanced", true);
  await project.edit("Balanced answer");
  const report = await until(
    () => project.reports.at(-1)?.startsWith("FAIL") && project.reports.at(-1),
    project.widgets,
  );

  // Assert
  assert.equal(afterBudget, "");
  assert.equal(await project.calls(), "prompt received\nExplain the value for publisher:quick.\n");
  assert.match(report, /publisher:quick[\s\S]*Balanced answer/);
});

test("when Quality consents to model review, reviews all applicable declared rules except suppressed matches", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:expensive", cost: "high" },
      { id: "publisher:unlabeled" },
      { id: "publisher:manual", recommendedUse: "manual" },
      { id: "publisher:required", pathTriggers: undefined },
      { id: "publisher:suppressed", cost: "low" },
    ],
  });
  await writeFile(
    join(project.cwd, ".omp-verifier.json"),
    JSON.stringify({
      requirements: [{ id: "publisher:required", path: "answer.txt" }],
      suppressions: [{ id: "publisher:suppressed", path: "answer.txt", reason: "Project policy excludes this check." }],
    }),
  );
  await project.setMode("quality", true);

  // Act
  await project.edit("Quality answer");
  await until(() => project.reports.some((report) => report.includes("publisher:required")), project.widgets);
  await project.waitForReviewToClear();

  // Assert
  assert.deepEqual((await project.calls()).match(/^Explain the value for .*$/gm), [
    "Explain the value for publisher:expensive.",
    "Explain the value for publisher:unlabeled.",
    "Explain the value for publisher:manual.",
    "Explain the value for publisher:required.",
  ]);
  assert.match(project.reports.join("\n"), /publisher:required[\s\S]*Quality answer/);
});

test("when one Quality review worker fails, reports the blocker and continues to the later rule", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:rejected", cost: "low" },
      { id: "publisher:later", cost: "low" },
    ],
    respondToPrompt: ({ id, gold }) =>
      gold === "Explain the value for publisher:rejected."
        ? { type: "response", id, command: "prompt", success: false }
        : undefined,
  });
  await project.setMode("quality", true);

  // Act
  await project.edit("Captured answer");
  await until(() => project.reports.some((report) => report.includes("publisher:later")), project.widgets);

  // Assert
  assert.match(project.reports[0], /^BLOCKED[\s\S]*publisher:rejected[\s\S]*OMP did not settle/);
  assert.match(project.reports[1], /^FAIL[\s\S]*publisher:later[\s\S]*Captured answer/);
});

test("when Quality has no model consent, does not submit evidence or yield review results", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await writeFile(project.file, "Private answer\n");
  const review = await project.startQualityReview(() => false);

  // Act
  const result = await review.next();

  // Assert
  assert.deepEqual(result, { value: undefined, done: true });
  assert.equal(await project.calls(), "");
});

test("when model consent is withdrawn between Quality results, does not submit a second review", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:first", cost: "low" },
      { id: "publisher:second", cost: "low" },
    ],
  });
  await writeFile(project.file, "Captured answer\n");
  let modelConsent = true;
  const review = await project.startQualityReview(() => modelConsent);
  const first = await review.next();

  // Act
  modelConsent = false;
  const second = await review.next();

  // Assert
  assert.equal(first.value?.label, "publisher:first");
  assert.deepEqual(second, { value: undefined, done: true });
  assert.equal(await project.calls(), "prompt received\nExplain the value for publisher:first.\n");
});

test("when a second edit arrives during model review, cancels the older worker and publishes only current feedback", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ quote }) => (quote === "Old answer" ? null : undefined),
  });
  await project.setMode("balanced", true);
  await project.edit("Old answer");
  await until(() => project.calls(), project.widgets);

  // Act
  await project.edit("New answer");
  const report = await until(
    () => project.reports.at(-1)?.startsWith("FAIL") && project.reports.at(-1),
    project.widgets,
  );

  // Assert
  assert.match(report, /New answer/);
  assert.doesNotMatch(project.reports.join("\n"), /Old answer/);
  assert.deepEqual((await project.calls()).trim().split("\n"), [
    "prompt received",
    "Explain the value for publisher:quick.",
    "cancelled",
    "prompt received",
    "Explain the value for publisher:quick.",
  ]);
});

test("when a profile has the former submission history, automatic review still sends eligible evidence", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await project.setMode("balanced", true);
  const history = join(project.agentDir, "verifier", "automatic-review");
  await mkdir(history, { recursive: true });
  await writeFile(join(history, "submissions.json"), JSON.stringify(Array(10).fill(Date.now())));

  // Act
  await project.edit("Eligible answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /FAIL[\s\S]*Eligible answer/);
  assert.match(await project.calls(), /prompt received/);
});

test("when OMP rejects the review prompt before invoking the model, reports BLOCKED without waiting for a result event", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({ type: "response", id, command: "prompt", success: false }),
  });
  await project.setMode("balanced", true);

  // Act
  await project.edit("Captured answer");
  const report = await until(
    () => project.reports.at(-1)?.startsWith("BLOCKED") && project.reports.at(-1),
    project.widgets,
  );

  // Assert
  assert.match(report, /Automatic model review did not complete/);
  assert.match(report, /OMP did not settle the automatic review prompt/);
});

test("when a held worker handshake completes without changes, sends the current evidence and shows its finding", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await project.setMode("balanced", true);
  await project.holdHandshake();
  await project.edit("Captured answer");
  await project.waitForHandshake();

  // Act
  await project.releaseHandshake();
  const report = await until(
    () => project.reports.at(-1)?.startsWith("FAIL") && project.reports.at(-1),
    project.widgets,
  );

  // Assert
  assert.equal(await project.calls(), "prompt received\nExplain the value for publisher:quick.\n");
  assert.match(report, /publisher:quick[\s\S]*Captured answer/);
});

test("when source changes during worker startup, does not send the captured evidence", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await project.setMode("balanced", true);
  await project.holdHandshake();
  await project.edit("Captured answer");
  await project.waitForHandshake();

  // Act
  await writeFile(project.file, "An external edit\n");
  await project.releaseHandshake();
  await project.waitForHandshakeCompletion();
  await project.waitForReviewToClear();

  // Assert
  assert.doesNotMatch(await project.calls(), /prompt received/);
});

test("when HEAD changes during worker startup, does not send the captured evidence", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await project.setMode("balanced", true);
  await project.holdHandshake();
  await project.edit("Captured answer");
  await project.waitForHandshake();

  // Act
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "Advance HEAD",
    ],
    { cwd: project.cwd },
  );
  await project.releaseHandshake();
  await project.waitForHandshakeCompletion();
  await project.waitForReviewToClear();

  // Assert
  assert.equal(await project.calls(), "");
});

test("when model consent is withdrawn during worker startup, keeps current local feedback without sending source", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:file-check", cost: "low", entry: "./file-check.mjs" },
      { id: "publisher:quick", cost: "low" },
    ],
    fileFinding: { status: "FAIL", summary: "Explain the value locally." },
  });
  await project.setMode("balanced", true);
  await project.holdHandshake();
  await project.edit("Captured answer");
  await project.waitForHandshake();

  // Act
  await project.setMode("balanced");
  await project.releaseHandshake();
  await project.waitForHandshakeCompletion();
  await project.waitForReviewToClear();
  const report = await until(
    () => project.reports.at(-1)?.startsWith("FAIL") && project.reports.at(-1),
    project.widgets,
  );

  // Assert
  assert.match(report, /publisher:file-check[\s\S]*Explain the value locally/);
  assert.equal(project.reports.length, 1);
  assert.equal(await project.calls(), "");
});
