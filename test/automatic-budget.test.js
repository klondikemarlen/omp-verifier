import assert from "node:assert/strict";
import { cp, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { verifierModeCommand, verifierTierCommand } from "#root/omp-plugin/verifier-mode.js";

import { installProjectEslint, projectFixture } from "./project-lint-fixture.js";

import { registerAutomaticBudget } from "#root/omp-plugin/automatic-budget.js";

const bad = "export const answer=42;\n";
const good = "export const answer = 42;\n";

async function until(read) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;

    await delay(20);
  }
  assert.fail("Expected automatic verification state was not observed");
}

async function fixture(t, { automatic = true } = {}) {
  const cwd = await projectFixture(t);
  const file = join(cwd, "answer.js");
  const evidence = join(cwd, "node_modules", "started");
  const gate = join(cwd, "node_modules", "hold");
  await mkdir(join(cwd, "node_modules"));
  await writeFile(join(cwd, ".gitignore"), "node_modules/\n");
  await writeFile(
    join(cwd, "package.json"),
    JSON.stringify({
      type: "module",
      scripts: { lint: "eslint . --max-warnings 0" },
      devDependencies: { prettier: "^3.0.0", eslint: "^10.0.0" },
    }),
  );
  await writeFile(
    join(cwd, "eslint.config.js"),
    `
import { appendFile, access } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
if (/(^|\\/)(eslint|eslint\\.js)$/.test(process.argv[1])) {
  await appendFile(${JSON.stringify(evidence)}, 'started\\n');
  while (await access(${JSON.stringify(gate)}).then(() => true, () => false)) await setTimeout(20);
}
export default [{ rules: { 'no-undef': 'error' } }];
`,
  );
  await installProjectEslint(cwd);
  const prettier = dirname(fileURLToPath(import.meta.resolve("prettier/package.json")));
  await cp(prettier, join(cwd, "node_modules", "prettier"), { recursive: true });

  const events = new Map();
  const widgets = [];
  const ctx = { cwd, mode: "tui", agent: { kind: "main" }, ui: { setWidget: (_key, lines) => widgets.push(lines) } };
  const agentDir = join(cwd, "node_modules", "verifier-profile");
  const setMode = async (mode, tier = "budget") => {
    if (mode === "automatic") await verifierTierCommand([tier], agentDir);
    return verifierModeCommand(mode === "automatic" ? [mode, "--allow-project-tools"] : [mode], agentDir);
  };
  if (automatic) await setMode("automatic");
  const reports = [];
  const messages = [];
  const expand = registerAutomaticBudget(
    {
      on: (event, handler) => events.set(event, handler),
      sendMessage: (message, options) => {
        reports.push(message.content.split("\n"));
        messages.push({ message, options });
      },
    },
    agentDir,
  );
  t.after(() => events.get("session_shutdown")());

  return {
    cwd,
    file,
    gate,
    widgets,
    reports,
    messages,
    agentDir,
    setMode,
    expand: (token, overrides) => expand(token, { ...ctx, ...overrides }),
    begin: (overrides) => events.get("before_agent_start")({ reason: "prompt" }, { ...ctx, ...overrides }),
    context: (messages) => events.get("context")({ messages }, ctx),
    end: (event = {}, overrides) => events.get("agent_end")(event, { ...ctx, ...overrides }),
    invocations: async () =>
      (
        await readFile(evidence, "utf8").catch((error) => {
          if (error.code !== "ENOENT") throw error;

          return "";
        })
      )
        .split("\n")
        .filter(Boolean).length,
  };
}

test("when a turn misformats a file, reports only that finding on the edited path", async (t) => {
  // Arrange
  const project = await fixture(t);
  await writeFile(join(project.cwd, "unrelated.js"), "unrelatedUndefined();\n");

  // Act
  await project.begin();
  await writeFile(project.file, bad);
  project.end({ willContinue: true });
  project.end();
  const finding = await until(() => project.reports.find((lines) => lines.some((line) => line.startsWith("FAIL"))));
  await project.begin();
  project.end();
  await project.begin();

  // Assert
  assert.match(
    finding.join("\n"),
    /^FAIL Verifier · Automatic edit · Budget\nFile +answer\.js[\s\S]*× FAIL Project Formatting[\s\S]*answer\.js/,
  );
  assert.match(finding.join("\n"), /Checks +1 failed \| 1 passed \(2\)\nDuration +\d/);
  assert.doesNotMatch(finding.join("\n"), /Project Lint|unrelated|Automatic checks do not cover/);
  assert.equal(await readFile(project.file, "utf8"), bad);
  assert.equal(await project.invocations(), 1);
});

test("when lint finds a violation, shows the source location and rule instead of the invocation", async (t) => {
  // Arrange
  const project = await fixture(t);

  // Act
  await project.begin();
  await writeFile(project.file, "export const answer = unknownValue;\n");
  project.end();
  const finding = await until(() => project.reports.find((lines) => lines.includes("× FAIL Project Lint")));

  // Assert
  assert.match(finding.join("\n"), /Finding: answer\.js:1:\d+ · no-undef[\s\S]*Message: 'unknownValue' is not defined/);
  assert.doesNotMatch(finding.join("\n"), /Inputs \(not findings\)|Command:/);
});

test("the next prompt receives a current lint finding before the user message", async (t) => {
  // Arrange
  const project = await fixture(t);
  const prompt = { role: "user", content: "Continue" };
  await project.begin();
  await writeFile(project.file, "export const answer = unknownValue;\n");
  project.end();
  await until(() => project.reports.some((lines) => lines.includes("× FAIL Project Lint")));

  // Act
  await project.begin();
  const feedback = await project.context([prompt]);

  // Assert
  assert.match(feedback.messages[0].content, /verifier:project-lint.*answer\.js:1:.*no-undef/);
  assert.deepEqual(feedback.messages.slice(1), [prompt]);
});

test("a repair between prompt start and provider submission suppresses obsolete lint feedback", async (t) => {
  // Arrange
  const project = await fixture(t);
  const prompt = { role: "user", content: "Continue" };
  await project.begin();
  await writeFile(project.file, "export const answer = unknownValue;\n");
  project.end();
  await until(() => project.reports.some((lines) => lines.includes("× FAIL Project Lint")));
  await project.begin();

  // Act
  await writeFile(project.file, good);
  const feedback = await project.context([prompt]);

  // Assert
  assert.equal(feedback, undefined);
});

test("when lint is slow, admits the next turn, coalesces edits and suppresses the obsolete failure", async (t) => {
  // Arrange
  const project = await fixture(t);
  await writeFile(project.gate, "hold");
  await project.begin();
  await writeFile(project.file, bad);
  project.end();
  await until(() => project.invocations());

  // Act
  for (const source of ["export const answer=7;\n", good]) {
    await project.begin();
    await writeFile(project.file, source);
    project.end();
  }
  await project.begin();
  assert.equal(await project.invocations(), 1);
  await unlink(project.gate);
  await until(
    async () =>
      (await project.invocations()) === 2 &&
      project.widgets.slice(-2)[0]?.[0].includes("checking") &&
      project.widgets.at(-1) === undefined,
  );

  // Assert
  assert.deepEqual(project.reports, []);
  assert.equal(await readFile(project.file, "utf8"), good);
});

test("when an editing turn moves to a second checkout, does not publish the first checkout's findings there", async (t) => {
  // Arrange
  const other = await fixture(t);
  const project = await fixture(t);
  await writeFile(project.gate, "hold");
  await project.begin();
  await writeFile(project.file, "export const answer = firstCheckoutOnly;\n");
  project.end();
  await until(() => project.invocations());

  // Act
  await project.begin({ cwd: other.cwd });
  await writeFile(other.file, "export const answer = secondCheckoutOnly;\n");
  project.end({}, { cwd: other.cwd });
  await project.begin({ cwd: other.cwd });
  await unlink(project.gate);
  const finding = await until(() => project.reports.find((lines) => lines.includes("× FAIL Project Lint")));

  // Assert
  assert.match(finding.join("\n"), /secondCheckoutOnly/);
  assert.doesNotMatch(finding.join("\n"), /firstCheckoutOnly/);
  assert.equal(await other.invocations(), 1);
});

test("when a subagent changes a file, starts no checks", async (t) => {
  // Arrange
  const project = await fixture(t);
  const subagent = { agent: { kind: "sub" } };

  // Act
  await project.begin(subagent);
  await writeFile(project.file, bad);
  project.end({}, subagent);
  await project.begin();
  project.end();
  await project.begin();

  // Assert
  assert.equal(await project.invocations(), 0);
  assert.deepEqual(project.widgets, []);
});

test("when the profile turns Automatic on and off, the same session switches without restarting", async (t) => {
  // Arrange
  const project = await fixture(t, { automatic: false });

  // Act
  await project.begin();
  await writeFile(project.file, bad);
  project.end();
  await project.setMode("automatic");
  await project.begin();
  await writeFile(project.file, "export const answer=43;\n");
  project.end();
  await until(() => project.reports.at(-1)?.includes("× FAIL Project Formatting"));
  await project.setMode("manual");
  await project.begin();
  await writeFile(project.file, bad);
  project.end();
  await project.begin();

  // Assert
  assert.equal(await project.invocations(), 1);
  assert.equal(project.widgets.at(-1), undefined);
});

async function writeDrafts(cwd, count) {
  for (let index = 0; index < count; index++) {
    await writeFile(join(cwd, `${index}.txt`), "draft");
  }
}

test("when a read-only Balanced turn starts with 671 dirty files, reports nothing", async (t) => {
  // Arrange
  const project = await fixture(t, { automatic: false });
  await project.setMode("automatic", "balanced");
  // The fixture already has three untracked setup files.
  await writeDrafts(project.cwd, 668);

  // Act
  await project.begin();
  project.end();
  await project.begin();

  // Assert
  assert.deepEqual(project.reports, []);
  assert.equal(await project.invocations(), 0);
});

test("when Balanced edits one of 671 dirty files, checks only that file without approval", async (t) => {
  // Arrange
  const project = await fixture(t, { automatic: false });
  await project.setMode("automatic", "balanced");
  await writeFile(project.file, good);
  await writeFile(join(project.cwd, "unrelated.js"), "unrelatedUndefined();\n");
  await writeDrafts(project.cwd, 666);
  const rpc = { mode: "rpc", hasUI: false };

  // Act
  await project.begin(rpc);
  await writeFile(project.file, bad);
  project.end({}, rpc);
  const report = (await until(() => project.reports[0])).join("\n");

  // Assert
  assert.match(report, /FAIL Verifier · Automatic edit · Balanced[\s\S]*× FAIL Project Formatting[\s\S]*answer\.js/);
  assert.doesNotMatch(report, /BLOCKED|\/verifier expand|unrelated/);
  assert.equal(await project.invocations(), 1);
});

test("when a turn edits 257 paths, requires approval to check only that edit", async (t) => {
  // Arrange
  const project = await fixture(t);

  // Act
  await project.begin();
  await writeDrafts(project.cwd, 256);
  await writeFile(project.file, "export const answer = unknownValue;\n");
  project.end();
  const report = (await until(() => project.reports[0])).join("\n");
  const token = report.match(/\/verifier expand (\w+)/)[1];
  const wrongCheckout = await project.expand(token, { cwd: dirname(project.cwd) });
  const beforeApproval = await project.invocations();
  await project.expand(token);
  const expandedReport = (await until(() => project.reports[1])).join("\n");

  // Assert
  assert.match(report, /257 paths exceed 256/);
  assert.match(wrongCheckout, /No matching/);
  assert.equal(beforeApproval, 0);
  assert.equal(await project.invocations(), 1);
  assert.match(expandedReport, /FAIL Project Lint[\s\S]*'unknownValue' is not defined/);
  assert.match(expandedReport, /Format check is limited to 256 selected paths/);
  assert.match(await project.expand(token), /No matching/);
});

test("when more than 2000 dirty paths prevent a pre-edit snapshot, cannot expand the missing snapshot", async (t) => {
  // Arrange
  const project = await fixture(t);
  await writeDrafts(project.cwd, 1998);

  // Act
  await project.begin();
  const report = (await until(() => project.reports[0])).join("\n");

  // Assert
  assert.match(report, /^BLOCKED Verifier · Automatic edit · Budget\n/);
  assert.match(report, /2001 dirty paths exceed the 2000-path limit\. Missing pre-edit snapshot\./);
  assert.match(report, /Reduce the number of dirty paths before starting a new edit/);
  assert.doesNotMatch(report, /\/verifier expand/);
});

async function installSampleChecks(project) {
  const provider = join(dirname(project.agentDir), "plugins", "node_modules", "sample-verifier");
  await mkdir(provider, { recursive: true });
  const check = {
    label: "Sample",
    description: "Check the changed JavaScript",
    entry: "./check.mjs",
    pathTriggers: ["**/*.js"],
  };
  await writeFile(
    join(provider, "package.json"),
    JSON.stringify({
      name: "sample-verifier",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          { ...check, id: "sample:eligible", label: "Sample file check", cost: "medium" },
          { ...check, id: "sample:manual", recommendedUse: "manual" },
          { ...check, id: "sample:high-cost", cost: "high" },
          { ...check, id: "sample:slow", timeoutMs: 60_000 },
          { ...check, id: "sample:hunk", executionScope: "changed-lines" },
          { ...check, id: "sample:unmatched", pathTriggers: ["**/*.rb"] },
        ],
      },
    }),
  );
  await writeFile(join(provider, "index.js"), "");
  await writeFile(
    join(provider, "check.mjs"),
    `
    console.log(JSON.stringify({
      status: "FAIL",
      summary: "Sample finding",
      evidence: [JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS).join(", "), "x".repeat(130), "third detail"].join("\\n"),
    }));
  `,
  );
}

test("when Quality checks an edit, runs expensive and manual rules only on unsuppressed paths", async (t) => {
  // Arrange
  const project = await fixture(t);
  await installSampleChecks(project);
  await project.setMode("automatic", "quality");
  await writeFile(
    join(project.cwd, ".omp-verifier.json"),
    JSON.stringify({
      requirements: [{ id: "test:missing", path: "**/*.js" }],
      suppressions: [{ id: "sample:high-cost", path: "excluded.js", reason: "Generated file" }],
    }),
  );

  // Act
  await project.begin();
  await writeFile(project.file, good);
  await writeFile(join(project.cwd, "excluded.js"), good);
  project.end();
  const { message } = await until(() => project.messages.at(-1));

  // Assert
  assert.match(message.content, /^FAIL Verifier · Automatic edit · Quality\nFiles +2 in the working tree\n/);
  const report = message.details.expanded;
  assert.match(report, /FAIL sample:manual/);
  assert.match(report, /FAIL sample:slow/);
  assert.ok(report.includes("FAIL sample:high-cost\n  Sample finding\n  Evidence: answer.js\n"));
  assert.doesNotMatch(report, /sample:unmatched/);
  assert.match(report, /BLOCKED test:missing/);
});

test("when switching from Budget to Balanced, both run eligible scripts only on matching files", async (t) => {
  // Arrange
  const project = await fixture(t);
  await installSampleChecks(project);

  // Act
  await project.begin();
  await writeFile(project.file, bad);
  project.end();
  const budgetReport = (await until(() => project.messages[0])).message.details.expanded;
  await project.setMode("automatic", "balanced");
  await project.begin();
  await writeFile(project.file, good);
  await writeFile(join(project.cwd, "notes.txt"), "Only JavaScript matches the check.\n");
  project.end();
  const balancedPreview = (await until(() => project.reports[1])).join("\n");
  const { message, options } = project.messages.at(-1);

  // Assert
  assert.match(budgetReport, /FAIL Verifier · Automatic edit · Budget/);
  assert.match(budgetReport, /FAIL verifier:project-format/);
  for (const { message } of project.messages) {
    for (const id of ["eligible", "manual", "slow", "hunk", "high-cost"]) {
      assert.ok(message.details.expanded.includes(`FAIL sample:${id}\n  Sample finding\n  Evidence: answer.js\n`));
    }
    assert.doesNotMatch(message.details.expanded, /sample:unmatched|notes\.txt/);
  }
  assert.match(
    balancedPreview,
    /FAIL Verifier · Automatic edit · Balanced[\s\S]*× FAIL Sample file check[\s\S]*answer\.js/,
  );
  assert.match(balancedPreview, /x…\n {2}… Preview shortened/);
  assert.match(balancedPreview, /Checks +5 failed \| 2 passed \(7\)/);
  assert.doesNotMatch(balancedPreview, /notes\.txt|third detail/);
  assert.equal(message.display, true);
  assert.equal(options.triggerTurn, false);
  assert.match(message.details.expanded, /x{130}[\s\S]*third detail/);
  assert.ok(project.widgets.every((lines) => !lines || lines.every((line) => line.startsWith("RUN"))));
});

test("when a Git checkout has no applicable formatter or linter, shows no verdict", async (t) => {
  // Arrange
  const project = await fixture(t);
  await project.setMode("automatic", "balanced");
  const other = await projectFixture(t);

  // Act
  const session = { cwd: other };
  await project.begin(session);
  await writeFile(join(other, "notes.txt"), "No project tools.\n");
  project.end({}, session);
  await until(() => project.widgets.length >= 2 && project.widgets.at(-1) === undefined);

  // Assert
  assert.deepEqual(project.reports, []);
});

test("when a checkout configures Prettier, Automatic Balanced distinguishes missing setup from bad formatting", async (t) => {
  // Arrange
  const project = await fixture(t);
  await project.setMode("automatic", "balanced");
  const cwd = await projectFixture(t);
  const session = { cwd };
  const path = join(cwd, "sample.json");
  const unformatted = '{"value":1}\n';
  await writeFile(join(cwd, ".prettierrc.yaml"), "tabWidth: 2\n");
  await writeFile(join(cwd, ".gitignore"), "node_modules/\n");

  // Act
  await project.begin(session);
  await writeFile(path, '{"value":0}\n');
  project.end({}, session);
  const missing = await until(() =>
    project.reports.at(-1)?.includes("! BLOCKED Project Formatting") ? project.reports.at(-1) : undefined,
  );
  await writeFile(join(cwd, "package.json"), '{"devDependencies":{"prettier":"^3.0.0"}}\n');
  await mkdir(join(cwd, "node_modules"));
  await cp(join(project.cwd, "node_modules", "prettier"), join(cwd, "node_modules", "prettier"), { recursive: true });
  await project.begin(session);
  await writeFile(path, unformatted);
  project.end({}, session);
  const mismatch = await until(() =>
    project.reports.at(-1)?.includes("× FAIL Project Formatting") ? project.reports.at(-1) : undefined,
  );

  // Assert
  assert.match(missing.join("\n"), /\.prettierrc\.yaml[\s\S]*Declare Prettier 3 in the root package\.json/);
  assert.match(mismatch.join("\n"), /sample\.json/);
  assert.equal(await readFile(path, "utf8"), unformatted);
});
