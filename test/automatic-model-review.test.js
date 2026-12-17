import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { withRuntimeLock } from "#root/bin/omp-verifier-runtime.mjs";
import { registerAutomaticBudget } from "#root/omp-plugin/automatic-budget.js";
import { reserveAutomaticReview } from "#root/omp-plugin/automatic-review-limit.js";
import { verifierModeCommand } from "#root/omp-plugin/verifier-mode.js";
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
  const provider = join(state, "plugins", "node_modules", "publisher");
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
          ...check,
          label: check.id,
          description: "Assess a documented answer.",
          ...(check.entry ? {} : { mode: "agentic", contract: `./${check.id.split(":")[1]}.json` }),
          pathTriggers: ["**/*.txt"],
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
    const response = respondToPrompt({ id, quote });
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
    models: { resolve: () => ({ provider: "fixture", id: "quick" }) },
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
    setMode: (tier, model = false) =>
      verifierModeCommand(
        ["automatic", "--allow-project-tools", "--tier", tier, ...(model ? ["--allow-model-review"] : [])],
        agentDir,
      ),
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

test("when a cancelled submission uses the last slot, next edits still get local feedback without another submission", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:file-check", cost: "low", entry: "./file-check.mjs" },
      { id: "publisher:quick", cost: "low" },
    ],
    fileFinding: { status: "FAIL", summary: "Explain the value locally." },
    respondToPrompt: ({ quote }) => (quote === "Last admitted answer" ? null : undefined),
  });
  const { signal } = new AbortController();
  for (let i = 0; i < 9; i++) await reserveAutomaticReview(project.agentDir, signal);
  await project.setMode("balanced", true);
  await project.edit("Last admitted answer");
  await until(async () => (await project.calls()).includes("prompt received"), project.widgets);

  // Act
  await project.edit("Next answer");
  const blocked = await until(
    () => project.reports.find((report) => report.includes("submission limit")),
    project.widgets,
  );
  await project.edit("Another answer");
  await until(
    () => project.reports.filter((report) => report.includes("Explain the value locally.")).length === 3,
    project.widgets,
  );

  // Assert
  assert.match(blocked, /BLOCKED[\s\S]*next automatic slot opens at/);
  assert.deepEqual((await project.calls()).trim().split("\n"), [
    "prompt received",
    "Explain the value for publisher:quick.",
    "cancelled",
  ]);
  assert.equal(project.reports.filter((report) => report.includes("submission limit")).length, 1);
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

test("when guidance changes while waiting for a profile slot, does not send the captured evidence", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  const guidance = join(project.cwd, "AGENTS.md");
  await writeFile(guidance, "Explain values in prose.\n");
  await project.setMode("balanced", true);
  const waiting = join(project.cwd, "node_modules", "waiting-for-slot");
  const realFlock = execFileSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).trim();
  const flock = join(project.cwd, "node_modules", "flock");

  // Act
  await withRuntimeLock(join(project.agentDir, "verifier", "automatic-review"), async () => {
    await writeFile(flock, `#!/bin/sh\nprintf 'waiting' > '${waiting}'\nexec '${realFlock}' "$@"\n`, { mode: 0o700 });
    await project.edit("Captured answer");
    await until(() => readFile(waiting, "utf8").catch(() => undefined), project.widgets);
    await writeFile(guidance, "Explain values with a worked example.\n");
  });
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /BLOCKED[\s\S]*captured source or project context changed/);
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
