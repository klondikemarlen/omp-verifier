import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import draftInvestigation from "#root/omp-plugin/draft-investigation.js";
import { readDeliveryProjectText } from "#root/omp-plugin/semantic-project-source.js";
import { verifierModeCommand, verifierTierCommand } from "#root/omp-plugin/verifier-mode.js";

import { projectFixture } from "./project-lint-fixture.js";

import { registerAutomaticBudget } from "#root/omp-plugin/automatic-budget.js";
import { validateSemanticCitations } from "#root/omp-plugin/semantic-citations.js";

async function until(read, widgets) {
  const end = Date.now() + 5_000;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  assert.fail(`Automatic review did not reach the expected state: ${JSON.stringify(widgets)}`);
}

test("when a reviewer searches the draft, only lines it reads become supporting evidence", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const path = "controller.js";
  await writeFile(join(root, path), "reject();\naccept();\n");
  const { sha256 } = await readDeliveryProjectText(root, path);
  const inventory = { files: [{ path, sha256 }], complete: true };
  const review = draftInvestigation(root, inventory, {}, t.signal);
  const citation = { path, line: 2, quote: "accept();" };

  // Act
  const search = await review.respond({ toolName: "search_draft", arguments: { literal: "accept" } });
  const searchEvidence = structuredClone(review.initialContext);
  const page = await review.respond({ toolName: "read_draft", arguments: { path, line: 2 } });

  // Assert
  assert.deepEqual(search.matches, [{ path, line: 2 }]);
  assert.throws(() => validateSemanticCitations([citation], searchEvidence), /not in the captured evidence/);
  assert.equal(page.lines[0], "2|accept();");
  assert.equal(validateSemanticCitations([citation], review.initialContext)[0].line, 2);
});

test("when an indexed file changes before a lookup, the reviewer receives no replacement source", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const path = "controller.js";
  await writeFile(join(root, path), "reject();");
  const { sha256 } = await readDeliveryProjectText(root, path);
  const review = draftInvestigation(root, { files: [{ path, sha256 }] }, {}, t.signal);
  await writeFile(join(root, path), "accept();");

  // Act
  const lookup = review.respond({ toolName: "read_draft", arguments: { path } });

  // Assert
  await assert.rejects(lookup, /changed: controller.js/);
});

test("when an indexed source disappears before lookup, the missing file blocks draft review", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const path = "controller.js";
  await writeFile(join(root, path), "accept();");
  const { sha256 } = await readDeliveryProjectText(root, path);
  const review = draftInvestigation(root, { files: [{ path, sha256 }] }, {}, t.signal);
  await unlink(join(root, path));

  // Act
  const lookup = review.respond({ toolName: "read_draft", arguments: { path } });

  // Assert
  await assert.rejects(lookup, {
    status: "BLOCKED",
    message: "Draft source unavailable: controller.js. File missing.",
  });
});

test("when opening an indexed source fails, draft review reports a safe project-relative error", async (t) => {
  const root = await projectFixture(t);
  const path = "controller.js";
  const absolutePath = join(root, path);
  await writeFile(absolutePath, "accept();");
  const { sha256 } = await readDeliveryProjectText(root, path);
  const review = draftInvestigation(root, { files: [{ path, sha256 }] }, {}, t.signal);
  await unlink(absolutePath);
  await symlink(path, absolutePath);

  const lookup = review.respond({ toolName: "read_draft", arguments: { path } });

  await assert.rejects(lookup, {
    status: "ERROR",
    message: "Could not read captured project source: controller.js.",
  });
  assert.equal(review.initialContext.targetedContext, undefined);
});

async function automaticReviewFixture(
  t,
  {
    checks,
    filename = "answer.txt",
    requiredContext = ["changed-code"],
    respondToPrompt = () => undefined,
    draftCalls = [],
    extraCitations = [],
    replyBytes = 0,
    replyText,
    fileFinding,
    models = {
      "@tiny": { provider: "fixture", id: "tiny", reasoning: false },
      "@smol": { provider: "fixture", id: "smol", reasoning: true },
      "@advisor": { provider: "fixture", id: "advisor", reasoning: true },
    },
  },
) {
  const cwd = await projectFixture(t);
  const state = join(cwd, "node_modules");
  const agentDir = join(state, "profile");
  const packageDirectory = join(state, "plugins", "node_modules");
  const provider = join(packageDirectory, "publisher");
  const file = join(cwd, filename);
  const calls = join(state, "calls");
  const waiting = join(state, "worker-waiting");
  const release = join(state, "release-worker");
  const handshakeCompleted = join(state, "worker-handshake-completed");
  const resultRelease = join(state, "release-result");
  await mkdir(provider, { recursive: true });
  await writeFile(release, "");
  await writeFile(resultRelease, "");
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
        requiredContext,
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
const draftCalls = ${JSON.stringify(draftCalls)};
let promptId;
function nextLookup() {
  const id = String(draftCalls.length);
  const call = draftCalls.shift();
  console.log(JSON.stringify({ type: 'host_tool_call', id, ...call }));
}
let assessment;
process.on('SIGTERM', () => {
  fs.appendFileSync(calls, 'cancelled\\n');
  process.exit(0);
});
for (const flag of ['--no-tools', '--no-skills', '--no-context-files', '--no-session']) {
  if (!process.argv.includes(flag)) process.exit(42);
}
const selector = process.argv.find(arg => arg.startsWith('--model='))?.slice('--model='.length);
const routes = {
  'fixture/tiny:off': { id: 'tiny', effort: 'off' },
  'fixture/smol:low': { id: 'smol', effort: 'low' },
  'fixture/advisor:low': { id: 'advisor', effort: 'low' },
};
const route = routes[selector];
if (!route) process.exit(42);
function afterRelease(path, action) {
  if (fs.existsSync(path)) return action();
  const gate = setInterval(() => {
    if (!fs.existsSync(path)) return;
    clearInterval(gate);
    action();
  }, 10);
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { type, id, message, result } = JSON.parse(line);
  if (type === 'host_tool_result') {
    if (draftCalls.length) return nextLookup();
    const page = JSON.parse(result.content[0].text);
    const quote = page.lines[0].slice(page.lines[0].indexOf('|') + 1);
    assessment.citations = [{ path: page.path, line: page.line, quote }];
    return console.log(JSON.stringify({ type: 'prompt_result', id: promptId, status: 'completed', agentInvoked: true, sessionSettled: true }));
  }
  const reply = data => console.log(JSON.stringify({ type: 'response', id, success: true, data }));
  if (type === 'get_state') {
    reply({ model: { provider: 'fixture', id: route.id }, configuredThinkingLevel: route.effort, dumpTools: [] });
  }
  if (type === 'set_host_tools') return reply();
  if (type === 'set_event_filter') {
    if (fs.existsSync(${JSON.stringify(release)})) return reply();
    fs.writeFileSync(${JSON.stringify(waiting)}, 'ready');
    afterRelease(${JSON.stringify(release)}, () => {
      fs.writeFileSync(${JSON.stringify(handshakeCompleted)}, 'ready');
      reply();
    });
  }
  if (type === 'prompt') {
    const packet = JSON.parse(message.slice(message.indexOf('\\n') + 1));
    fs.writeFileSync(${JSON.stringify(join(state, "packet.json"))}, JSON.stringify(packet));
    const record = packet.context.changedCode.find(({path}) => path === ${JSON.stringify(filename)});
    const quote = record.content.split('\\n')[0].replace(/^1[|]/, '');
    fs.appendFileSync(calls, selector + ' ' + packet.standard.gold + '\\n');
    const response = respondToPrompt({ id, quote, gold: packet.standard.gold });
    if (response === null) return;
    if (response !== undefined) return console.log(JSON.stringify(response));
    assessment = {
      requestId: packet.requestId, status: 'FAIL', summary: quote, rationale: 'The value is unexplained.',
      citations: [{ path: record.path, line: 1, quote, state: record.state }, ...${JSON.stringify(extraCitations)}],
      findings: [{ path: record.path, summary: 'Explain the answer.' }],
    };
    if (draftCalls.length) {
      promptId = id;
      return nextLookup();
    }
    afterRelease(${JSON.stringify(resultRelease)}, () => {
      console.log(JSON.stringify({ type: 'prompt_result', id, status: 'completed', agentInvoked: true, sessionSettled: true }));
    });
  }
  if (type === 'get_last_assistant_text') {
    const text = ${JSON.stringify(replyText)} ?? JSON.stringify(assessment);
    reply({ text: text.padEnd(${replyBytes}) });
  }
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
  const details = [];
  const events = new Map();
  const expand = registerAutomaticBudget(
    {
      on: (name, hook) => events.set(name, hook),
      sendMessage(message) {
        reports.push(message.content);
        details.push(message.details.expanded);
      },
    },
    agentDir,
  );
  t.after(() => events.get("session_shutdown")());
  const ctx = {
    cwd,
    mode: "tui",
    agent: { kind: "main" },
    models: { resolve: (role) => models[role] },
    ui: { setWidget: (_id, lines) => widgets.push(lines) },
  };
  return {
    agentDir,
    cwd,
    file,
    widgets,
    reports,
    details,
    expand: (token) => expand(token, ctx),
    holdHandshake: () => unlink(release),
    waitForHandshake: () => until(() => readFile(waiting, "utf8").catch(() => undefined), widgets),
    releaseHandshake: () => writeFile(release, ""),
    waitForHandshakeCompletion: () => until(() => readFile(handshakeCompleted, "utf8").catch(() => undefined), widgets),
    waitForReviewToClear: () => until(() => widgets.at(-1) === undefined, widgets),
    holdResult: () => unlink(resultRelease),
    releaseResult: () => writeFile(resultRelease, ""),
    async activate(tier) {
      await verifierTierCommand([tier], agentDir);
      await verifierModeCommand(["automatic", "--allow-project-tools"], agentDir);
    },
    packet: async () => JSON.parse(await readFile(join(state, "packet.json"), "utf8")),
    startTurn: (prompt, branch = []) =>
      events.get("before_agent_start")(
        { reason: "prompt", prompt },
        {
          ...ctx,
          sessionManager: { getBranch: () => branch },
        },
      ),
    endTurn: () => events.get("agent_end")({}, ctx),
    async edit(value, prompt) {
      await this.startTurn(prompt);
      await writeFile(file, `${value}\n`);
      this.endTurn();
    },
    calls: () =>
      readFile(calls, "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      }),
  };
}

test("when a reply is 8000 bytes, validates it immediately", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:answer", cost: "low" }],
    replyBytes: 8000,
  });
  await project.activate("budget");

  // Act
  await project.edit("answer");
  const report = await until(() => project.reports[0], project.widgets);

  // Assert
  assert.match(report, /FAIL publisher:answer/);
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:answer.\n");
});

test("when a reply is 8001 bytes, approval validates it locally and consumes the expansion", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:answer", cost: "low" }],
    replyBytes: 8001,
  });
  await project.activate("budget");

  // Act
  await project.edit("answer");
  const blocked = await until(() => project.reports[0], project.widgets);

  // Assert
  assert.match(blocked, /BLOCKED[\s\S]*8001 bytes exceed 8000/);
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:answer.\n");

  // Act
  const token = blocked.match(/\/verifier expand (\w+)/)[1];
  await project.expand(token);
  const reviewed = await until(() => project.reports[1], project.widgets);

  // Assert
  assert.match(reviewed, /FAIL publisher:answer/);
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:answer.\n");

  // Act
  const reused = await project.expand(token);

  // Assert
  assert.match(reused, /No matching/);
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:answer.\n");
});

test("when the investigator uses its last lookup, automatic review accepts its cited finding", async (t) => {
  // Arrange
  const search = { toolName: "search_draft", arguments: { literal: "answer" } };
  const read = { toolName: "read_draft", arguments: { path: "answer.js", line: 2 } };
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:answer", cost: "low", pathTriggers: ["**/*.js"] }],
    filename: "answer.js",
    draftCalls: [...Array(15).fill(search), read],
  });
  await project.activate("budget");
  await verifierModeCommand(["automatic", "--allow-project-tools", "--investigate"], project.agentDir);

  // Act
  await project.edit("const answer = 42;\nexport default answer;");
  const report = await until(() => project.details[0], project.widgets);

  // Assert
  assert.match(report, /FAIL publisher:answer[\s\S]*answer\.js:2: "export default answer;"/);
});

test("when an investigator makes no lookups, the initial evidence includes the required caller", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:answer", cost: "low", pathTriggers: ["**/*.js"] }],
    filename: "answer.js",
    requiredContext: ["changed-code", "callers"],
  });
  const caller = 'import answer from "../answer.js";\nconsole.log(answer);\n';
  await mkdir(join(project.cwd, "api"));
  await writeFile(join(project.cwd, "api/controller.js"), caller);
  await project.activate("budget");
  await verifierModeCommand(["automatic", "--allow-project-tools", "--investigate"], project.agentDir);

  // Act
  await project.edit("export default 42;");
  await until(() => project.details[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.equal(packet.context.callers.find((file) => file.path === "api/controller.js")?.content, caller);
});

test("when a rule needs only changed source, its packet excludes unrelated sibling code", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [{ id: "publisher:answer", cost: "low" }] });
  await project.activate("budget");
  await writeFile(
    join(project.cwd, "unrelated.js"),
    "export const unrelated = true;\n" + "// unrelated\n".repeat(1000),
  );

  // Act
  await project.edit("answer\n" + "a".repeat(13000));
  await until(() => project.details[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.doesNotMatch(JSON.stringify(packet), /unrelated/);
});

test("when a worker cites an omitted sibling, the assessment fails validation", async (t) => {
  // Arrange
  const quote = "export const unrelated = true;";
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:answer", cost: "low" }],
    extraCitations: [{ path: "unrelated.js", line: 1, quote }],
  });
  await project.activate("budget");
  await writeFile(join(project.cwd, "unrelated.js"), `${quote}\n${"// unrelated\n".repeat(1000)}`);

  // Act
  await project.edit("answer\n" + "a".repeat(13000));
  const report = await until(() => project.details[0], project.widgets);

  // Assert
  assert.match(report, /ERROR[\s\S]*citation at citations\[1\] did not validate/);
});

test("when a changed document exceeds the packet budget, approval sends the entire file", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [{ id: "publisher:answer", cost: "low" }] });
  const document = "answer\n" + "paragraph\n".repeat(3000) + "last line";
  await project.activate("budget");

  // Act
  await project.edit(document);
  const report = await until(() => project.reports[0], project.widgets);
  const callsBeforeApproval = await project.calls();
  await project.expand(report.match(/\/verifier expand (\w+)/)[1]);
  await until(() => project.reports[1], project.widgets);

  // Assert
  assert.equal(callsBeforeApproval, "");
  assert.equal((await project.packet()).context.changedCode[0].content, `${document}\n`);
  assert.match(project.reports[1], /FAIL publisher:answer/);
});

test("when a packet exceeds the default, sends only the approved rule and refuses a changed source", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:large", cost: "low" },
      { id: "publisher:other", cost: "low" },
    ],
  });
  const adjacentFile = join(project.cwd, "other.txt");
  await project.activate("budget");

  // Act
  await project.startTurn();
  await writeFile(project.file, "answer\n" + "a".repeat(13000) + "\n");
  await writeFile(adjacentFile, "b".repeat(13000));
  project.endTurn();
  const report = await until(() => project.reports[0], project.widgets);
  const [first, second] = Array.from(report.matchAll(/\/verifier expand (\w+)/g), (match) => match[1]);
  assert.equal(await project.calls(), "");
  await project.expand(first);
  await until(() => project.reports[1], project.widgets);
  await writeFile(project.file, "changed externally");
  const stale = await project.expand(second);

  // Assert
  assert.match(project.reports[0], /Evidence: \d+ bytes exceed 24000/);
  assert.match(project.reports[1], /FAIL publisher:large/);
  assert.match(stale, /expired/);
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:large.\n");
});

test("when a packet fits exactly, sends it without approval and expires the previous offer", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [{ id: "publisher:answer", cost: "low" }] });
  const adjacentFile = join(project.cwd, "other.txt");
  await project.activate("budget");
  // Keep both source byte counts at five digits while adjusting the packet size.
  const draft = "answer\n" + "a".repeat(15000);
  await project.startTurn();
  await writeFile(project.file, `${draft}\n`);
  await writeFile(adjacentFile, "b".repeat(10000));
  project.endTurn();
  const blocked = await until(() => project.reports[0], project.widgets);
  const excess = Number(blocked.match(/Evidence: (\d+) bytes/)[1]) - 24000;

  // Act
  await project.startTurn();
  await writeFile(project.file, `${draft.slice(0, -excess)}\n`);
  await writeFile(adjacentFile, "c".repeat(10000));
  project.endTurn();
  await until(() => project.reports[1], project.widgets);
  const expired = await project.expand(blocked.match(/\/verifier expand (\w+)/)[1]);

  // Assert
  assert.match(expired, /No matching/);
  assert.match(project.reports[1], /FAIL publisher:answer/);
  assert.equal(Buffer.byteLength(JSON.stringify(await project.packet())), 24000);
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:answer.\n");
});

test("when review takes minutes, updates only the widget and finishes the original call", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [{ id: "publisher:answer", cost: "low" }] });
  await project.activate("budget");
  await project.holdResult();
  t.mock.timers.enable({ apis: ["setInterval"] });
  await project.edit("answer");
  await until(() => project.calls(), project.widgets);

  // Act
  t.mock.timers.tick(60_000);
  const first = project.widgets.at(-1);
  t.mock.timers.tick(60_000);
  const second = project.widgets.at(-1);
  assert.deepEqual(project.reports, []);
  await project.releaseResult();
  await project.waitForReviewToClear();
  t.mock.timers.tick(60_000);

  // Assert
  assert.match(first[0], /publisher:answer… 1 min/);
  assert.match(second[0], /publisher:answer… 2 min/);
  assert.equal(project.widgets.at(-1), undefined);
  assert.match(project.reports[0], /FAIL publisher:answer/);
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:answer.\n");
});

test("when the worker times out, grants one longer attempt without another offer", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [{ id: "publisher:answer", cost: "low" }] });
  await project.activate("budget");
  const schedule = globalThis.setTimeout;
  const deadlines = [];
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms === 600_000 || ms === 1_200_000) {
      deadlines.push(ms);
      return schedule(callback, 1, ...args);
    }
    return schedule(callback, ms, ...args);
  });

  // Act
  await project.edit("answer");
  const report = await until(() => project.reports[0], project.widgets);
  await project.expand(report.match(/\/verifier expand (\w+)/)[1]);
  const retry = await until(() => project.reports[1], project.widgets);

  // Assert
  assert.match(report, /ERROR[\s\S]*timed out after 10 minutes[\s\S]*another model call with up to 20 minutes/);
  assert.match(retry, /ERROR[\s\S]*timed out after 20 minutes/);
  assert.doesNotMatch(retry, /\/verifier expand/);
  assert.deepEqual(deadlines, [600_000, 1_200_000]);
});

const fixtureAlignment = {
  id: "marlens-rules:test-fixture-api-alignment",
  cost: "high",
  pathTriggers: ["test/**"],
};

test("when a fixture starts dirty, review cites the starting draft without sharing the conversation", async (t) => {
  // Arrange
  const filename = "test/dirty.test.cts";
  const project = await automaticReviewFixture(t, {
    checks: [fixtureAlignment],
    filename,
    extraCitations: [{ path: filename, state: "deleted", line: 1, quote: "createFixture('draft');" }],
  });
  await mkdir(dirname(project.file));
  await writeFile(project.file, "createFixture('committed');\n");
  execFileSync("git", ["add", filename], { cwd: project.cwd });
  execFileSync("git", ["commit", "-qm", "Record fixture"], { cwd: project.cwd });
  await writeFile(project.file, "createFixture('draft');\n");
  await verifierTierCommand(["quality"], project.agentDir);
  await verifierModeCommand(
    ["automatic", "--allow-project-tools", "--investigate", "--prompt-history"],
    project.agentDir,
  );

  const branch = [
    { type: "message", message: { role: "user", content: "Private user request." } },
    { type: "message", message: { role: "assistant", content: "Private assistant proposal." } },
  ];

  // Act
  await project.startTurn("Private conversation.", branch);
  await writeFile(project.file, "createFixture('changed');\n");
  project.endTurn();
  const report = await until(() => project.details[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.match(report, /FAIL marlens-rules:test-fixture-api-alignment/);
  assert.match(report, /test\/dirty\.test\.cts:1 \(deleted\): "createFixture\('draft'\);"/);
  assert.equal(packet.context.editComparison.history, undefined);
  assert.doesNotMatch(JSON.stringify(packet), /Private user request|Private assistant proposal|Private conversation/);
});

test("when a fixture is new, review receives absence evidence without requiring intent", async (t) => {
  // Arrange
  const filename = "test/new.test.js";
  const project = await automaticReviewFixture(t, { checks: [fixtureAlignment], filename });
  await mkdir(dirname(project.file));
  await project.activate("quality");

  // Act
  await project.edit("createFixture('new');");
  await until(() => project.details[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.deepEqual(
    packet.context.changedCode.map(({ path, state, content }) => [path, state, content]),
    [
      [filename, "present", "createFixture('new');\n"],
      [filename, "absent", undefined],
    ],
  );
});

const readabilityCheck = {
  id: "marlens-rules:scoped-readability",
  cost: "high",
  pathTriggers: ["**/*.js"],
};

test("when a file replaces a directory, readability cites the dirty child that disappeared", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "src/answer.js" });
  await project.activate("quality");
  const directory = dirname(project.file);
  await mkdir(directory);
  await writeFile(project.file, "export const answer = 1;\n");
  execFileSync("git", ["add", "src/answer.js"], { cwd: project.cwd });
  execFileSync("git", ["commit", "-qm", "Initial answer"], { cwd: project.cwd });
  await writeFile(project.file, "export const answer = 2;\n");

  // Act
  await project.startTurn("Verifier intent: Replace src with a file.");
  await unlink(project.file);
  await rmdir(directory);
  await writeFile(directory, "replacement");
  project.endTurn();
  const report = await until(() => project.details[0], project.widgets);

  // Assert
  assert.match(report, /src\/answer\.js:1 \(deleted\): "export const answer = 2;"/);
});

test("when a symlink replaces a directory, readability rejects the substitute child", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "src/answer.js" });
  await project.activate("quality");
  const directory = dirname(project.file);
  await mkdir(directory);
  await writeFile(project.file, "original();");
  execFileSync("git", ["add", "src/answer.js"], { cwd: project.cwd });
  execFileSync("git", ["commit", "-qm", "Initial answer"], { cwd: project.cwd });
  await mkdir(join(project.cwd, "other"));
  await writeFile(join(project.cwd, "other/answer.js"), "substitute();");

  // Act
  await project.startTurn("Verifier intent: Replace src with a link.");
  await unlink(project.file);
  await rmdir(directory);
  await symlink("other", directory);
  project.endTurn();
  const report = await until(() => project.details[0], project.widgets);

  // Assert
  assert.match(report, /BLOCKED verifier:automatic[\s\S]*bounded regular source file: src\b/);
  assert.equal(await project.calls(), "");
});

test("when a follow-up accepts a proposal, readability gets the exchange and starting draft without tool output", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");
  await verifierModeCommand(
    ["automatic", "--allow-project-tools", "--investigate", "--prompt-history"],
    project.agentDir,
  );
  await writeFile(project.file, "const value = 4;\n");
  const branch = [
    { type: "message", message: { role: "user", content: "Preserve behavior." } },
    { type: "message", message: { role: "toolResult", content: "tool data" } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Rename value to answer?" }] } },
  ];

  // Act
  await project.startTurn("Yes.", branch);
  await writeFile(project.file, "const answer = 4;\n");
  project.endTurn();
  await until(() => project.details[0], project.widgets);
  const { context } = await project.packet();

  // Assert
  assert.deepEqual(
    context.editComparison.history.map(({ role, text }) => [role, text]),
    [
      ["user", "Preserve behavior."],
      ["assistant", "Rename value to answer?"],
      ["user", "Yes."],
    ],
  );
  assert.equal(context.changedCode.find(({ state }) => state === "deleted").content, "1|const value = 4;\n2|");
});

test("when history is revoked during startup, only the comparison is withheld", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    filename: "answer.js",
    checks: [readabilityCheck, { id: "publisher:other", cost: "low", pathTriggers: ["**/*.js"] }],
  });
  await project.activate("quality");
  await verifierModeCommand(
    ["automatic", "--allow-project-tools", "--investigate", "--prompt-history"],
    project.agentDir,
  );
  await project.holdHandshake();
  await project.edit("const answer = 4;", "Rename the value.");
  await project.waitForHandshake();

  // Act
  await verifierModeCommand(["automatic", "--allow-project-tools", "--investigate"], project.agentDir);
  await project.releaseHandshake();
  const report = await until(() => project.details[0], project.widgets);

  // Assert
  assert.match(report, /BLOCKED marlens-rules:scoped-readability[\s\S]*Prompt history sharing was disabled/);
  assert.match(report, /FAIL publisher:other/);
  const prompts = (await project.calls())
    .trim()
    .split("\n")
    .filter((line) => line !== "cancelled");
  assert.deepEqual(prompts, ["fixture/tiny:off Explain the value for publisher:other."]);
});

test("when a source file is new, readability sees its absence before the edit", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");

  // Act
  await project.edit("export const answer = 3;", "Verifier intent: Add the answer.");
  await until(() => project.reports.some((report) => report.includes(readabilityCheck.id)), project.widgets);
  const packet = await project.packet();

  // Assert
  assert.deepEqual(
    packet.context.changedCode.map(({ state, content }) => [state, content]),
    [
      ["present", "export const answer = 3;\n"],
      ["absent", undefined],
    ],
  );
});

test("when a source file starts clean, readability compares the edit with the committed source", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");
  await writeFile(project.file, "export const answer = 1;\n");
  execFileSync("git", ["add", "answer.js"], { cwd: project.cwd });
  execFileSync("git", ["commit", "-qm", "Initial answer"], { cwd: project.cwd });

  // Act
  await project.edit("export const answer = 3;", "Verifier intent: Set answer to three.");
  await until(() => project.reports.some((report) => report.includes(readabilityCheck.id)), project.widgets);
  const packet = await project.packet();

  // Assert
  assert.deepEqual(
    packet.context.changedCode.map(({ state, content }) => [state, content]),
    [
      ["present", "export const answer = 3;\n"],
      ["deleted", "export const answer = 1;\n"],
    ],
  );
});

test("when an edit prompt includes private background, readability receives only the addressed intent", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");

  // Act
  await project.edit("export const answer = 3;", "Verifier intent: Set answer to three.\nPrivate background");
  await until(() => project.reports.some((report) => report.includes(readabilityCheck.id)), project.widgets);
  const packet = await project.packet();

  // Assert
  assert.equal(packet.context.editComparison.intent, "Set answer to three.");
  assert.doesNotMatch(JSON.stringify(packet), /Private background/);
});

test("when a tracked file already has a draft, readability compares against the draft instead of the commit", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");
  await writeFile(project.file, "export const answer = 1;\n");
  execFileSync("git", ["add", "answer.js"], { cwd: project.cwd });
  execFileSync("git", ["commit", "-qm", "Initial answer"], { cwd: project.cwd });
  await writeFile(project.file, "export const answer = 2;\n");

  // Act
  await project.edit("export const answer = 3;", "Verifier intent: Set answer to three.");
  await until(() => project.reports.some((report) => report.includes(readabilityCheck.id)), project.widgets);
  const packet = await project.packet();

  // Assert
  assert.deepEqual(
    packet.context.changedCode.map(({ state, content }) => [state, content]),
    [
      ["present", "export const answer = 3;\n"],
      ["deleted", "export const answer = 2;\n"],
    ],
  );
});

test("when unrelated dirty notes fill the draft budget, readability still compares the dirty code", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");
  await writeFile(join(project.cwd, "a-notes.txt"), "x".repeat(256_000));
  await writeFile(project.file, "export const answer = 2;\n");

  // Act
  await project.edit("export const answer = 3;", "Verifier intent: Update the answer.");
  await until(() => project.details[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.deepEqual(
    packet.context.changedCode.map(({ path, state, content }) => [path, state, content]),
    [
      ["answer.js", "present", "export const answer = 3;\n"],
      ["answer.js", "deleted", "export const answer = 2;\n"],
    ],
  );
});

test("when Quality reviews deletion of a dirty tracked file, it validates a citation to the deleted draft", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");
  await writeFile(project.file, "export const answer = 1;\n");
  execFileSync("git", ["add", "answer.js"], { cwd: project.cwd });
  execFileSync("git", ["commit", "-qm", "Initial answer"], { cwd: project.cwd });
  await writeFile(project.file, "export const answer = 2;\n");

  // Act
  await project.startTurn("Verifier intent: Remove the answer.");
  await unlink(project.file);
  project.endTurn();
  const report = await until(() => project.details[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.match(report, /FAIL marlens-rules:scoped-readability/);
  assert.match(report, /answer\.js:1 \(deleted\): "export const answer = 2;"/);
  assert.equal(packet.context.editComparison.intent, "Remove the answer.");
  assert.deepEqual(
    packet.context.changedCode.map(({ path, state, content }) => ({ path, state, content })),
    [
      { path: "answer.js", state: "deleted", content: "export const answer = 2;\n" },
      { path: "answer.js", state: "absent-after", content: undefined },
    ],
  );
});

test("when Quality reviews deletion of an untracked file, it validates a citation to the deleted draft", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");
  await writeFile(project.file, "export const answer = 3;\n");

  // Act
  await project.startTurn("Verifier intent: Remove the draft answer.");
  await unlink(project.file);
  project.endTurn();
  const report = await until(() => project.details[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.match(report, /FAIL marlens-rules:scoped-readability/);
  assert.match(report, /answer\.js:1 \(deleted\): "export const answer = 3;"/);
  assert.equal(packet.context.editComparison.intent, "Remove the draft answer.");
  assert.deepEqual(
    packet.context.changedCode.map(({ path, state, content }) => ({ path, state, content })),
    [
      { path: "answer.js", state: "deleted", content: "export const answer = 3;\n" },
      { path: "answer.js", state: "absent-after", content: undefined },
    ],
  );
});

test("when a deleted draft exceeds the evidence limit, Quality blocks without sending a review", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [readabilityCheck], filename: "answer.js" });
  await project.activate("quality");
  await writeFile(project.file, `// ${"a".repeat(256000)}\n`);

  // Act
  await project.startTurn("Verifier intent: Remove the oversized draft.");
  await unlink(project.file);
  project.endTurn();
  const report = await until(() => project.details[0], project.widgets);

  // Assert
  assert.match(report, /BLOCKED marlens-rules:scoped-readability[\s\S]*could not capture changed files: answer\.js/);
  assert.equal(await project.calls(), "");
});

const configurationCheck = {
  id: "marlens-rules:configuration-intent-alignment",
  cost: "high",
  pathTriggers: ["**/*.yaml"],
};

test("when Quality reviews a committed configuration reorder, it shares both sides and only the stated intent", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [configurationCheck], filename: "regions.yaml" });
  await project.activate("quality");
  await writeFile(project.file, "regions: [east, west, north]\n");
  execFileSync("git", ["add", "regions.yaml"], { cwd: project.cwd });
  execFileSync("git", ["commit", "-qm", "Initial regions"], { cwd: project.cwd });

  // Act
  await project.edit("regions: [north, west]", "Verifier intent: Remove east only.\nPrivate background");
  const report = await until(() => project.reports[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.match(report, /FAIL marlens-rules:configuration-intent-alignment/);
  assert.equal(packet.context.editComparison.intent, "Remove east only.");
  assert.doesNotMatch(JSON.stringify(packet), /Private background/);
  assert.deepEqual(
    packet.context.changedCode.map(({ path, state, content }) => ({ path, state, content })),
    [
      { path: "regions.yaml", state: "present", content: "regions: [north, west]\n" },
      { path: "regions.yaml", state: "deleted", content: "regions: [east, west, north]\n" },
    ],
  );
});

test("when Quality reviews an untracked configuration reorder, it shares both sides and only the stated intent", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [configurationCheck], filename: "regions.yaml" });
  await project.activate("quality");
  await writeFile(project.file, "regions: [east, west, north]\n");

  // Act
  await project.edit("regions: [north, west]", "Verifier intent: Remove east only.\nPrivate background");
  const report = await until(() => project.reports[0], project.widgets);
  const packet = await project.packet();

  // Assert
  assert.match(report, /FAIL marlens-rules:configuration-intent-alignment/);
  assert.equal(packet.context.editComparison.intent, "Remove east only.");
  assert.doesNotMatch(JSON.stringify(packet), /Private background/);
  assert.deepEqual(
    packet.context.changedCode.map(({ path, state, content }) => ({ path, state, content })),
    [
      { path: "regions.yaml", state: "present", content: "regions: [north, west]\n" },
      { path: "regions.yaml", state: "deleted", content: "regions: [east, west, north]\n" },
    ],
  );
});

test("when Git normalizes a clean CRLF configuration, the reviewer sees the checkout line endings", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [configurationCheck], filename: "regions.yaml" });
  await project.activate("quality");
  await writeFile(join(project.cwd, ".gitattributes"), "regions.yaml text eol=crlf\n");
  await writeFile(project.file, "regions:\r\n  - east\r\n  - west\r\n");
  const git = (...args) => execFileSync("git", args, { cwd: project.cwd, encoding: "utf8" });
  git("add", ".gitattributes", "regions.yaml");
  git("commit", "-qm", "Normalize region list");
  assert.equal(git("show", "HEAD:regions.yaml"), "regions:\n  - east\n  - west\n");
  assert.equal(git("status", "--porcelain", "--", "regions.yaml"), "");

  // Act
  await project.edit("regions:\r\n  - west\r", "Verifier intent: Remove east only.");
  await until(() => project.reports.some((report) => report.includes(configurationCheck.id)), project.widgets);

  // Assert
  const packet = await project.packet();
  const before = packet.context.changedCode.find((record) => record.state === "deleted");
  assert.equal(before.content, "regions:\r\n  - east\r\n  - west\r\n");
});

test("when a line appears on both sides of an edit, only an explicit side identifies the citation", () => {
  // Arrange
  const citation = { path: "regions.yaml", line: 1, quote: "regions:" };
  const context = {
    editComparison: { intent: "Remove east." },
    changedCode: [
      { path: citation.path, state: "present", content: "regions:\n  - west\n" },
      { path: citation.path, state: "deleted", content: "regions:\n  - east\n  - west\n" },
    ],
  };

  // Act
  const before = validateSemanticCitations([{ ...citation, state: "deleted" }], context);

  // Assert
  assert.deepEqual(before, [{ ...citation, state: "deleted" }]);
  assert.throws(() => validateSemanticCitations([citation], context), /requires state/);
});

test("when intent is missing, Quality blocks configuration review without sending the prompt", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [configurationCheck], filename: "regions.yaml" });
  await project.activate("quality");

  // Act
  await project.edit("regions: [west]", "Private prompt\nVerifier intent: Quoted example");
  await until(() => project.reports.some((report) => report.includes(configurationCheck.id)), project.widgets);

  // Assert
  assert.match(
    project.reports.join("\n"),
    /BLOCKED marlens-rules:configuration-intent-alignment[\s\S]*explicit turn intent/,
  );
  assert.equal(await project.calls(), "");
});

test("when a configuration baseline exceeds 256 files, expansion captures it for the next edit only", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, { checks: [configurationCheck], filename: "regions.yaml" });
  await project.activate("quality");
  for (let index = 0; index < 256; index++) {
    await writeFile(join(project.cwd, `${index}.yaml`), "region: draft\n");
  }
  await writeFile(project.file, "regions: [east, west, north]\n");

  // Act
  await project.edit("regions: [west, north]", "Verifier intent: Remove east.");
  const blocked = await until(() => project.reports[0], project.widgets);
  const token = blocked.match(/\/verifier expand (\w+)/)[1];
  const callsBeforeApproval = await project.calls();
  await project.expand(token);
  await project.edit("regions: [north]", "Verifier intent: Remove west.");
  const reviewed = await until(() => project.reports[1], project.widgets);
  await project.edit("regions: []", "Verifier intent: Remove north.");
  const blockedAgain = await until(() => project.reports[2], project.widgets);

  // Assert
  assert.match(
    blocked,
    /Configuration baseline exceeds 256 paths[\s\S]*capture up to 2000 configuration paths locally/,
  );
  assert.equal(callsBeforeApproval, "");
  assert.match(reviewed, /FAIL marlens-rules:configuration-intent-alignment/);
  const packet = await project.packet();
  const before = packet.context.changedCode.find((record) => record.state === "deleted");
  assert.equal(before.content, "regions: [west, north]\n");
  assert.match(blockedAgain, /Configuration baseline exceeds 256 paths/);
});

test("when a draft baseline is too large, Budget blocks rather than treating the edit as a new file", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ ...configurationCheck, cost: "low" }],
    filename: "regions.yaml",
  });
  await project.activate("budget");
  await writeFile(project.file, "region: " + "a".repeat(17000));

  // Act
  await project.edit("region: west", "Verifier intent: Rename the region.");
  await until(() => project.reports.some((report) => report.includes(configurationCheck.id)), project.widgets);

  // Assert
  assert.match(
    project.reports.join("\n"),
    /BLOCKED marlens-rules:configuration-intent-alignment[\s\S]*Incomplete configuration comparison/,
  );
  assert.equal(await project.calls(), "");
});

test("when Budget checks an edit, sends every eligible low-cost review to a non-reasoning tiny model", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:medium", cost: "medium" },
      { id: "publisher:unlabeled" },
      { id: "publisher:quick", cost: "low" },
      { id: "publisher:second", cost: "low" },
    ],
  });
  await project.activate("budget");

  // Act
  await project.edit("Budget answer");
  await until(() => project.reports.some((report) => report.includes("publisher:second")), project.widgets);
  await project.waitForReviewToClear();

  // Assert
  assert.deepEqual((await project.calls()).trim().split("\n"), [
    "fixture/tiny:off Explain the value for publisher:quick.",
    "fixture/tiny:off Explain the value for publisher:second.",
  ]);
});

test("when Balanced checks an edit, sends low and medium rules to their own minimum roles", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:quick", cost: "low" },
      { id: "publisher:expensive", cost: "high" },
      { id: "publisher:middle", cost: "medium" },
      { id: "publisher:second-middle", cost: "medium", recommendedUse: "manual" },
      { id: "publisher:unlabeled" },
    ],
  });
  await project.activate("balanced");

  // Act
  await project.edit("Balanced answer");
  await until(() => project.reports.some((report) => report.includes("publisher:second-middle")), project.widgets);
  await project.waitForReviewToClear();

  // Assert
  assert.deepEqual((await project.calls()).trim().split("\n"), [
    "fixture/tiny:off Explain the value for publisher:quick.",
    "fixture/smol:low Explain the value for publisher:middle.",
    "fixture/smol:low Explain the value for publisher:second-middle.",
  ]);
});

test("when Quality checks an edit, routes applicable rules to their minimum roles and skips suppressed matches", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:expensive", cost: "high" },
      { id: "publisher:unlabeled" },
      { id: "publisher:manual", recommendedUse: "manual" },
      { id: "publisher:quick", cost: "low" },
      { id: "publisher:middle", cost: "medium" },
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
  await project.activate("quality");

  // Act
  await project.edit("Quality answer");
  await until(() => project.details[0]?.includes("publisher:required"), project.widgets);
  await project.waitForReviewToClear();

  // Assert
  assert.deepEqual((await project.calls()).trim().split("\n"), [
    "fixture/advisor:low Explain the value for publisher:expensive.",
    "fixture/advisor:low Explain the value for publisher:unlabeled.",
    "fixture/advisor:low Explain the value for publisher:manual.",
    "fixture/tiny:off Explain the value for publisher:quick.",
    "fixture/smol:low Explain the value for publisher:middle.",
    "fixture/advisor:low Explain the value for publisher:required.",
  ]);
});

test("when an unrelated provider is missing, Balanced still sends the matching installed review", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await writeFile(
    join(project.cwd, ".omp-verifier.json"),
    JSON.stringify({ requirements: [{ id: "publisher:missing", path: "answer.txt" }] }),
  );
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  await until(() => project.reports.some((report) => report.includes("publisher:quick")), project.widgets);

  // Assert
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:quick.\n");
});

test("when one Quality review worker fails, reports the error and continues to the later rule", async (t) => {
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
  await project.activate("quality");

  // Act
  await project.edit("Captured answer");
  await until(() => project.reports.some((report) => report.includes("publisher:later")), project.widgets);

  // Assert
  assert.equal(project.reports.length, 1);
  assert.match(project.reports[0], /ERROR publisher:rejected[\s\S]*OMP rejected the automatic review prompt/);
  assert.match(project.reports[0], /FAIL[\s\S]*publisher:later[\s\S]*Captured answer/);
});

test("when three reviews lack the same model, one edit report explains the blocker once alongside local findings", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:local", entry: "./check.mjs" },
      { id: "publisher:first" },
      { id: "publisher:second" },
      { id: "publisher:third" },
    ],
    fileFinding: { status: "FAIL", summary: "Explain the value locally." },
    models: {},
  });
  await project.activate("quality");

  // Act
  await project.edit("Captured answer");
  await until(() => project.details[0], project.widgets);

  // Assert
  assert.equal(project.reports.length, 1);
  for (const view of [project.reports[0], project.details[0]]) {
    assert.match(view, /Explain the value locally/);
    assert.match(view, /publisher:first, publisher:second, publisher:third/);
    assert.equal(view.match(/No model is configured for OMP role @advisor/g)?.length, 1);
    assert.match(view, /1 failed \| 3 blocked/);
  }
});

test("when Balanced has no smol model, identifies the missing role without sending the medium review", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:middle", cost: "medium" }],
    models: {},
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /^BLOCKED[\s\S]*publisher:middle[\s\S]*No model is configured for OMP role @smol/);
  assert.equal(await project.calls(), "");
});

test("when project suppression configuration is malformed, reports the blocker without sending a matching review", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await writeFile(join(project.cwd, ".omp-verifier.json"), "{");
  await project.activate("budget");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);
  await project.waitForReviewToClear();

  // Assert
  assert.match(report, /^BLOCKED[\s\S]*Invalid verification suppression configuration/);
  assert.equal(await project.calls(), "");
});

test("when a second edit arrives during model review, cancels the older worker and publishes only current feedback", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ quote }) => (quote === "Old answer" ? null : undefined),
  });
  await project.activate("balanced");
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
    "fixture/tiny:off Explain the value for publisher:quick.",
    "cancelled",
    "fixture/tiny:off Explain the value for publisher:quick.",
  ]);
});

test("when a profile has the former submission history, automatic review still sends eligible evidence", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await project.activate("balanced");
  const history = join(project.agentDir, "verifier", "automatic-review");
  await mkdir(history, { recursive: true });
  await writeFile(join(history, "submissions.json"), JSON.stringify(Array(10).fill(Date.now())));

  // Act
  await project.edit("Eligible answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /FAIL[\s\S]*Eligible answer/);
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:quick.\n");
});

test("when OMP rejects the review prompt before invoking the model, reports ERROR without waiting for a result event", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({ type: "response", id, command: "prompt", success: false, error: "private-path" }),
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(
    () => project.reports.at(-1)?.startsWith("ERROR") && project.reports.at(-1),
    project.widgets,
  );

  // Assert
  assert.match(report, /Automatic model review did not complete/);
  assert.match(report, /OMP rejected the automatic review prompt/);
  assert.doesNotMatch(report, /private-path/);
});

test("when an expanded reviewer reply is not JSON, reports a safe error without another model call", async (t) => {
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    replyText: "private-provider-payload",
    replyBytes: 8001,
  });
  await project.activate("balanced");

  await project.edit("Captured answer");
  const offer = await until(() => project.reports[0], project.widgets);
  await project.expand(offer.match(/\/verifier expand (\w+)/)[1]);
  const report = await until(() => project.reports[1], project.widgets);

  assert.match(report, /ERROR[\s\S]*did not return valid JSON/);
  assert.match(report, /Run the named check explicitly/);
  assert.doesNotMatch(report, /private-provider-payload/);
  assert.deepEqual(await recordedPrompts(project), ["fixture/tiny:off Explain the value for publisher:quick."]);
});

async function recordedPrompts(project) {
  return (await project.calls())
    .trim()
    .split("\n")
    .filter((line) => line !== "cancelled");
}

test("when OMP handles the prompt locally, automatic review reports a safe error", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({
      type: "response",
      id,
      command: "prompt",
      success: true,
      data: { agentInvoked: false },
    }),
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /^ERROR/);
  assert.match(report, /handled the review prompt without invoking an agent/);
  assert.doesNotMatch(report, /private-path|Captured answer/);
  assert.deepEqual(await recordedPrompts(project), ["fixture/tiny:off Explain the value for publisher:quick."]);
});

test("when the prompt completes without an agent, automatic review reports a safe error", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({
      type: "prompt_result",
      id,
      status: "completed",
      agentInvoked: false,
      sessionSettled: true,
    }),
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /^ERROR/);
  assert.match(report, /completed the review prompt without invoking an agent/);
  assert.doesNotMatch(report, /private-path|Captured answer/);
  assert.deepEqual(await recordedPrompts(project), ["fixture/tiny:off Explain the value for publisher:quick."]);
});

test("when the review is aborted, automatic review reports a safe error", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({
      type: "prompt_result",
      id,
      status: "aborted",
      agentInvoked: true,
      sessionSettled: true,
    }),
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /^ERROR/);
  assert.match(report, /aborted the automatic review prompt/);
  assert.doesNotMatch(report, /private-path|Captured answer/);
  assert.deepEqual(await recordedPrompts(project), ["fixture/tiny:off Explain the value for publisher:quick."]);
});

test("when OMP reports a structured HTTP 429, automatic review reports a safe error", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({
      type: "prompt_result",
      id,
      status: "error",
      agentInvoked: true,
      sessionSettled: true,
      error: { httpStatus: 429, message: "private-path", retryable: true },
    }),
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /^ERROR/);
  assert.match(report, /automatic review error \(HTTP 429\)/);
  assert.doesNotMatch(report, /private-path|Captured answer/);
  assert.deepEqual(await recordedPrompts(project), ["fixture/tiny:off Explain the value for publisher:quick."]);
});

test("when only raw error text mentions a rate limit, automatic review reports a safe error", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({
      type: "prompt_result",
      id,
      status: "error",
      agentInvoked: true,
      sessionSettled: true,
      error: { message: "private-path HTTP 429", retryable: true },
    }),
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /^ERROR/);
  assert.match(report, /reported an automatic review error(?! \(HTTP)/);
  assert.doesNotMatch(report, /private-path|Captured answer/);
  assert.deepEqual(await recordedPrompts(project), ["fixture/tiny:off Explain the value for publisher:quick."]);
});

test("when the agent completes without settlement, automatic review reports a safe error", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({
      type: "prompt_result",
      id,
      status: "completed",
      agentInvoked: true,
      sessionSettled: false,
    }),
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /^ERROR/);
  assert.match(report, /agent completed but OMP did not confirm session settlement/);
  assert.doesNotMatch(report, /private-path|Captured answer/);
  assert.deepEqual(await recordedPrompts(project), ["fixture/tiny:off Explain the value for publisher:quick."]);
});

test("when the prompt status is unrecognized, automatic review reports a safe error", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
    respondToPrompt: ({ id }) => ({
      type: "prompt_result",
      id,
      status: "private-path",
      agentInvoked: true,
      sessionSettled: true,
    }),
  });
  await project.activate("balanced");

  // Act
  await project.edit("Captured answer");
  const report = await until(() => project.reports.at(-1), project.widgets);

  // Assert
  assert.match(report, /^ERROR/);
  assert.match(report, /prompt outcome is unknown/);
  assert.doesNotMatch(report, /private-path|Captured answer/);
  assert.deepEqual(await recordedPrompts(project), ["fixture/tiny:off Explain the value for publisher:quick."]);
});

test("when a held worker handshake completes without changes, sends the current evidence and shows its finding", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await project.activate("balanced");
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
  assert.equal(await project.calls(), "fixture/tiny:off Explain the value for publisher:quick.\n");
  assert.match(report, /publisher:quick[\s\S]*Captured answer/);
});

test("when source changes during worker startup, does not send the captured evidence", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await project.activate("balanced");
  await project.holdHandshake();
  await project.edit("Captured answer");
  await project.waitForHandshake();

  // Act
  await writeFile(project.file, "An external edit\n");
  await project.releaseHandshake();
  await project.waitForHandshakeCompletion();
  await project.waitForReviewToClear();

  // Assert
  assert.doesNotMatch(await project.calls(), /^fixture\//m);
});

test("when HEAD changes during worker startup, does not send the captured evidence", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:quick", cost: "low" }],
  });
  await project.activate("balanced");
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

test("when Automatic switches to Manual during worker startup, keeps prior local feedback without sending source", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [
      { id: "publisher:file-check", cost: "low", entry: "./file-check.mjs" },
      { id: "publisher:quick", cost: "low" },
    ],
    fileFinding: { status: "FAIL", summary: "Explain the value locally." },
  });
  await project.activate("balanced");
  await project.holdHandshake();
  await project.edit("Captured answer");
  await project.waitForHandshake();

  // Act
  await verifierModeCommand(["manual"], project.agentDir);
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

test("when the tier changes during worker startup, does not send evidence for the old tier", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:middle", cost: "medium" }],
  });
  await project.activate("balanced");
  await project.holdHandshake();
  await project.edit("Captured answer");
  await project.waitForHandshake();

  // Act
  await verifierTierCommand(["budget"], project.agentDir);
  await project.releaseHandshake();
  await project.waitForHandshakeCompletion();
  await project.waitForReviewToClear();

  // Assert
  assert.equal(await project.calls(), "");
});

test("when the tier changes before an assessment returns, does not publish its old-tier finding", async (t) => {
  // Arrange
  const project = await automaticReviewFixture(t, {
    checks: [{ id: "publisher:middle", cost: "medium" }],
  });
  await project.activate("balanced");
  await project.holdResult();
  await project.edit("Captured answer");
  await until(() => project.calls(), project.widgets);

  // Act
  await verifierTierCommand(["budget"], project.agentDir);
  await project.releaseResult();
  await project.waitForReviewToClear();

  // Assert
  assert.deepEqual(project.reports, []);
});
