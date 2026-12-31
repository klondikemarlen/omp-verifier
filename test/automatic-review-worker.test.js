import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import test from "node:test";

import { runAutomaticModelReview } from "#root/omp-plugin/automatic-model-review.js";
import { runAutomaticReviewWorker } from "#root/omp-plugin/automatic-review-worker.js";
import draftInvestigation from "#root/omp-plugin/draft-investigation.js";
import { readDeliveryProjectText } from "#root/omp-plugin/semantic-project-source.js";

import { projectFixture } from "./project-lint-fixture.js";

async function reviewWorkerFixture(t, handleCommand, options = {}) {
  const cwd = await projectFixture(t);
  const privateDirectory = join(cwd, ".git");
  const calls = join(privateDirectory, "review-calls");
  const exchange = join(privateDirectory, "review-exchange");
  await writeFile(
    join(privateDirectory, "omp"),
    `#!${process.execPath}
    const assert = require('node:assert/strict');
    const { appendFileSync } = require('node:fs');
    const lines = require('node:readline').createInterface({ input: process.stdin });
    const state = ${JSON.stringify(options)};
    lines.on('line', (line) => {
      const command = JSON.parse(line);
      const { id, type } = command;
      const send = (frame) => console.log(JSON.stringify(frame));
      const reply = (data) => send({ type: 'response', id, success: true, data });
      const settle = (promptId) => send({ type: 'prompt_result', id: promptId, status: 'completed', agentInvoked: true, sessionSettled: true });
      if (type === 'get_state') {
        return reply({ dumpTools: [], model: { provider: 'fixture', id: 'reviewer' }, configuredThinkingLevel: 'off' });
      }
      if (type === 'set_event_filter') return reply();
      if (type === 'prompt') {
        appendFileSync(${JSON.stringify(calls)}, id + '\\n');
      }
      const record = data => appendFileSync(${JSON.stringify(exchange)}, JSON.stringify(data) + '\\n');
      (${handleCommand})({ assert, command, reply, send, settle, state, record });
    });
    `,
    { mode: 0o700 },
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${privateDirectory}${delimiter}${originalPath}`;
  t.after(() => {
    process.env.PATH = originalPath;
  });
  return {
    cwd,
    calls: async () => (await readFile(calls, "utf8")).trim().split("\n"),
    exchange: async () =>
      (await readFile(exchange, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

function runReview(t, cwd, investigate) {
  return runAutomaticReviewWorker({
    cwd,
    investigate,
    model: { provider: "fixture", id: "reviewer", reasoning: false },
    message: "Review the source.",
    instructions: "Return a verdict.",
    authorizeEvidence: async () => true,
    signal: t.signal,
    timeoutMs: 2_000,
  });
}

test("when lookups run out, tools are disabled before the last page and trailing calls settle", async (t) => {
  // Arrange
  const { cwd, exchange } = await reviewWorkerFixture(t, ({ assert, command, reply, send, settle, state, record }) => {
    const { type, id, tools, result } = command;
    const read = (id, path, line) =>
      send({ type: "host_tool_call", id, toolName: "read_draft", arguments: { path, line } });
    if (type === "set_host_tools") {
      record({ tools: tools.map((tool) => tool.name) });
      if (tools.length === 0) {
        // A trailing call arrived after the last lookup and before the tool removal response.
        read("17", "answer.js", 1);
        read("18", "answer.js", 1);
        read("19", "answer.js", 1);
        // Keep stdin responsive while withdrawal is outstanding.
        return setTimeout(() => {
          record({ withdrawal: "acknowledged" });
          reply();
        }, 50);
      }
      return reply();
    }
    if (type === "prompt") {
      state.promptId = id;
      return read("1", "missing.js", 1);
    }
    if (type === "host_tool_result") {
      const evidence = JSON.parse(result.content[0].text);
      if (Number(id) < 15) return read(String(Number(id) + 1), "missing.js", 1);
      if (id === "15") return read("16", "answer.js", 2);

      const { remainingLookups, lines, error } = evidence;
      record({ id, remainingLookups, lines, error });
      if (id === "19") settle(state.promptId);
      return;
    }
    if (type === "get_last_assistant_text") return reply({ text: "The page supports my verdict." });
    assert.fail(`Unexpected command ${type}`);
  });

  const path = "answer.js";
  await writeFile(join(cwd, path), "accept();\nreject();");
  const { sha256 } = await readDeliveryProjectText(cwd, path);
  const investigate = draftInvestigation(cwd, { files: [{ path, sha256 }], complete: true }, {}, t.signal);

  // Act
  const verdict = await runReview(t, cwd, investigate);

  // Assert
  assert.equal(verdict, "The page supports my verdict.");
  assert.deepEqual(await exchange(), [
    { tools: ["search_draft", "read_draft"] },
    { tools: [] },
    { withdrawal: "acknowledged" },
    { id: "16", remainingLookups: 0, lines: ["2|reject();"] },
    { id: "17", remainingLookups: 0, error: "Draft lookup budget exhausted" },
    { id: "18", remainingLookups: 0, error: "Draft lookup budget exhausted" },
    { id: "19", remainingLookups: 0, error: "Draft lookup budget exhausted" },
  ]);
  assert.deepEqual(
    investigate.initialContext.targetedContext.map(({ startLine }) => startLine),
    [2],
  );
});

async function reviewCitationFixture(t, { declaration, selected, files, investigate, lookup, citations, correction }) {
  const worker = await reviewWorkerFixture(
    t,
    ({ assert, command, reply, send, settle, state, record }) => {
      const { type, id, tools, message, result } = command;
      if (type === "set_host_tools") {
        state.tools = tools;
        return reply();
      }
      if (type === "prompt") {
        if (state.assessment) {
          record({ tools: state.tools, message });
          state.assessment.citations = state.correction;
          return settle(id);
        }
        const packet = JSON.parse(message.slice(message.indexOf("\n") + 1));
        state.assessment = {
          requestId: packet.requestId,
          status: "PASS",
          summary: "The supporting source follows the rule.",
          rationale: "The rule covers both files.",
          citations: state.citations,
        };
        if (!state.lookup) return settle(id);

        record({ tools: state.tools.map((tool) => tool.name) });
        state.promptId = id;
        return send({
          type: "host_tool_call",
          id: "lookup",
          ...state.lookup,
        });
      }
      if (type === "host_tool_result") {
        const { lines } = JSON.parse(result.content[0].text);
        record({ lines });
        return settle(state.promptId);
      }
      if (type === "get_last_assistant_text") return reply({ text: JSON.stringify(state.assessment) });
      assert.fail(`Unexpected command ${type}`);
    },
    { lookup, citations, correction },
  );
  const packagePath = join(worker.cwd, ".git");
  const manifestPath = join(packagePath, "package.json");
  const { id, label, contract } = declaration;
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(worker.cwd, path), content);
  }
  await writeFile(join(packagePath, "standard.md"), "The rule covers both files.");
  await writeFile(
    join(packagePath, contract),
    JSON.stringify({
      version: 1,
      standardId: id,
      source: "./standard.md",
      gold: "Assess supporting source.",
      requiredContext: ["changed-code"],
      rubric: [{ id: "rule", question: "Does the supporting source follow the rule?" }],
    }),
  );
  await writeFile(
    manifestPath,
    JSON.stringify({
      name: "fixture",
      omp: {
        verifications: [declaration],
      },
    }),
  );
  const check = { id, label, cost: "low", packageName: "fixture", packagePath, manifestPath };
  return {
    ...worker,
    async verdict() {
      for await (const result of runAutomaticModelReview({
        repositoryRoot: worker.cwd,
        selections: [{ check, matches: [{ path: selected }] }],
        investigate,
        resolveModel: () => ({ provider: "fixture", id: "reviewer", reasoning: false }),
        canShareEvidence: () => true,
        onStart: () => () => {},
        signal: t.signal,
      })) {
        return result;
      }
    },
  };
}

test("when a supporting quote mismatches, one tool-free correction uses the same evidence", async (t) => {
  // Arrange
  const changed = { path: "answer.js", line: 1, quote: "accept();" };
  const review = await reviewCitationFixture(t, {
    declaration: {
      id: "fixture:rule",
      mode: "agentic",
      label: "Fixture rule",
      description: "A rule for citation tests.",
      contract: "./rule.json",
    },
    selected: "answer.js",
    files: { "answer.js": "accept();", "sibling.js": "support();" },
    investigate: true,
    lookup: { toolName: "read_draft", arguments: { path: "sibling.js" } },
    citations: [changed, { path: "sibling.js", line: 1, quote: "not captured" }],
    correction: [changed, { path: "sibling.js", line: 1, quote: "support();" }],
  });

  // Act
  const verdict = await review.verdict();

  // Assert
  assert.equal(verdict.status, "PASS");
  assert.deepEqual(verdict.citations, [
    { path: "answer.js", line: 1, quote: "accept();" },
    { path: "sibling.js", line: 1, quote: "support();" },
  ]);
  assert.deepEqual(await review.calls(), ["automatic-review", "automatic-review-correction"]);
  const [initial, page, correction] = await review.exchange();
  assert.deepEqual(initial.tools, ["search_draft", "read_draft"]);
  assert.deepEqual(page.lines, ["1|support();"]);
  assert.deepEqual(correction.tools, []);
  assert.match(correction.message, /rejected a citation/);
});

test("when the corrected quote still mismatches, the verdict is blocked", async (t) => {
  // Arrange
  const changed = { path: "answer.js", line: 1, quote: "accept();" };
  const review = await reviewCitationFixture(t, {
    declaration: {
      id: "fixture:rule",
      mode: "agentic",
      label: "Fixture rule",
      description: "A rule for citation tests.",
      contract: "./rule.json",
    },
    selected: "answer.js",
    files: { "answer.js": "accept();", "sibling.js": "support();" },
    investigate: true,
    lookup: { toolName: "read_draft", arguments: { path: "sibling.js" } },
    citations: [changed, { path: "sibling.js", line: 1, quote: "not captured" }],
    correction: [changed, { path: "sibling.js", line: 1, quote: "still not captured" }],
  });

  // Act
  const verdict = await review.verdict();

  // Assert
  assert.equal(verdict.status, "BLOCKED");
  assert.match(verdict.evidence, /sibling\.js:1 does not match the captured source excerpt/);
  assert.deepEqual(await review.calls(), ["automatic-review", "automatic-review-correction"]);
  const [initial, page, correction] = await review.exchange();
  assert.deepEqual(initial.tools, ["search_draft", "read_draft"]);
  assert.deepEqual(page.lines, ["1|support();"]);
  assert.deepEqual(correction.tools, []);
  assert.match(correction.message, /rejected a citation/);
});

test("when a single-call citation is invalid, review blocks without correction", async (t) => {
  // Arrange
  const review = await reviewCitationFixture(t, {
    declaration: {
      id: "fixture:rule",
      mode: "agentic",
      label: "Fixture rule",
      description: "A rule for citation tests.",
      contract: "./rule.json",
    },
    selected: "answer.js",
    files: { "answer.js": "accept();", "sibling.js": "support();" },
    investigate: false,
    lookup: null,
    citations: [
      { path: "answer.js", line: 1, quote: "accept();" },
      { path: "sibling.js", line: 1, quote: "not captured" },
    ],
  });

  // Act
  const verdict = await review.verdict();

  // Assert
  assert.equal(verdict.status, "BLOCKED");
  assert.match(verdict.evidence, /sibling\.js:1 is not in the captured evidence/);
  assert.deepEqual(await review.calls(), ["automatic-review"]);
});

test("when only supporting evidence is cited, a correction can supply the changed path", async (t) => {
  // Arrange
  const review = await reviewCitationFixture(t, {
    declaration: {
      id: "fixture:rule",
      mode: "agentic",
      label: "Fixture rule",
      description: "A rule for citation tests.",
      contract: "./rule.json",
    },
    selected: "answer.js",
    files: { "answer.js": "accept();", "sibling.js": "support();" },
    investigate: true,
    lookup: { toolName: "read_draft", arguments: { path: "sibling.js" } },
    citations: [{ path: "sibling.js", line: 1, quote: "support();" }],
    correction: [{ path: "answer.js", line: 1, quote: "accept();" }],
  });

  // Act
  const verdict = await review.verdict();

  // Assert
  assert.equal(verdict.status, "PASS");
  assert.deepEqual(verdict.citations, [{ path: "answer.js", line: 1, quote: "accept();" }]);
  assert.deepEqual(await review.calls(), ["automatic-review", "automatic-review-correction"]);
  const [initial, page, correction] = await review.exchange();
  assert.deepEqual(initial.tools, ["search_draft", "read_draft"]);
  assert.deepEqual(page.lines, ["1|support();"]);
  assert.deepEqual(correction.tools, []);
  assert.match(correction.message, /citations must include a path in the current changed scope/);
});
