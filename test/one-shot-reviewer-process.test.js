import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { runOneShotReviewer } from "#root/omp-plugin/one-shot-reviewer-process.js";

const SHELL_STUB_OPTIONS = { skip: process.platform === "win32" };
const SELECTOR = "example-provider/organization/review-model.v2";
const RESOLVED_MODEL = { provider: "example-provider", id: "organization/review-model.v2" };

async function arrangeReviewer(t, {
  resolved = RESOLVED_MODEL,
  tools = ["bash"],
  configuredThinkingLevel = "medium",
  status = "completed",
  exitCode = 0,
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "omp-one-shot-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const env = {
    PATH: `${cwd}${delimiter}${process.env.PATH}`,
    OMP_VERIFIER_FRESH_REVIEWER: "old checkpoint",
    OMP_VERIFIER_ASSESSMENT_OWNER: "old owner",
    PI_SESSION_ID: "parent session id",
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }

  const requestPath = join(cwd, 'request "$(untrusted)"\nname.json');
  const coordinator = join(cwd, "coordinator's launcher.mjs");
  await writeFile(join(cwd, "omp"), `#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
const args = process.argv.slice(2);
writeFileSync('launch.json', JSON.stringify({
  args,
  request: process.env.OMP_VERIFIER_ONE_SHOT_REQUEST,
  coordinator: process.env.OMP_VERIFIER_COORDINATOR,
  owner: process.env.OMP_VERIFIER_ASSESSMENT_OWNER,
  checkpoint: process.env.OMP_VERIFIER_FRESH_REVIEWER,
  session: process.env.PI_SESSION_ID,
}), { flag: 'wx' });
let configuredThinkingLevel = ${JSON.stringify(configuredThinkingLevel)};
const thinkingLevel = 'medium';
createInterface({ input: process.stdin }).on('line', line => {
  const { type, id, message, level } = JSON.parse(line);
  appendFileSync('commands.jsonl', JSON.stringify({ type, message, level }) + '\\n');
  const response = { type: 'response', id, command: type, success: true };
  if (type === 'get_state') response.data = {
    model: ${JSON.stringify(resolved)},
    isStreaming: false,
    dumpTools: ${JSON.stringify(tools.map(name => ({ name })))},
    configuredThinkingLevel,
    thinkingLevel,
  };
  if (type === 'set_thinking_level') configuredThinkingLevel = level;
  console.log(JSON.stringify(response));
  if (type === 'prompt') {
    console.log('PASS from model prose; private reviewer content');
    console.error('private reviewer stderr');
    console.log(JSON.stringify({
      type: 'prompt_result', id, status: ${JSON.stringify(status)}, agentInvoked: true,
      error: { message: 'private reviewer content' },
    }));
  }
});
process.exitCode = ${exitCode};
`, { mode: 0o700 });
  return {
    cwd,
    requestPath,
    coordinator,
    model: SELECTOR,
    leaseOwner: "exact request owner",
    reviewTarget: {
      url: "https://github.com/example/consumer/pull/12",
      targetBranch: "release/next",
      baseCommit: "1".repeat(40),
      headCommit: "2".repeat(40),
    },
    handoff: "Scope evidence includes the accepted task.",
  };
}

async function readCommands(cwd) {
  return (await readFile(join(cwd, "commands.jsonl"), "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
}

test("one-shot review checks the route before giving one protected OMP process its exact request", SHELL_STUB_OPTIONS, async t => {
  // Arrange
  const review = await arrangeReviewer(t);

  // Act
  const result = await runOneShotReviewer({ ...review, model: `${review.model}:medium` });

  // Assert
  assert.equal(result, undefined, "the child transcript is not a verdict");
  const launch = JSON.parse(await readFile(join(review.cwd, "launch.json"), "utf8"));
  assert.equal(launch.request, review.requestPath);
  assert.equal(launch.coordinator, review.coordinator);
  assert.equal(launch.owner, review.leaseOwner);
  assert.equal(launch.checkpoint, undefined);
  assert.equal(launch.session, undefined);
  assert.ok(launch.args.includes(`--model=${SELECTOR}:medium`));
  assert.ok(launch.args.includes(`--verifier-exact-model=${SELECTOR}`));
  assert.ok(launch.args.includes("--no-session"));
  assert.ok(launch.args.includes("--tools=bash"));
  assert.ok(launch.args.includes("--no-prewalk"));
  assert.ok(launch.args.includes("--no-judge"));
  assert.ok(launch.args.includes("--no-spotlight"));
  assert.ok(!launch.args.includes("--offline"));
  assert.ok(!launch.args.some(arg => /^--(?:advisor|no-tools|no-extensions|auto-approve|approval-mode)(?:=|$)/.test(arg)));
  assert.ok(!launch.args.some(arg => arg.includes(review.requestPath) || arg.includes(review.coordinator) || arg.includes(review.leaseOwner)));
  const instructions = launch.args.find(arg => arg.startsWith("--append-system-prompt="));
  assert.match(instructions, /earlier pages.*already delivered/);
  assert.match(instructions, /evaluate "\$OMP_VERIFIER_ONE_SHOT_REQUEST" --assessment -/);
  const commands = await readCommands(review.cwd);
  assert.deepEqual(commands.map(command => command.type), ["get_state", "set_event_filter", "prompt"]);
  assert.deepEqual(JSON.parse(commands[2].message.split("\n")[1]), {
    reviewTarget: review.reviewTarget,
    taskContext: review.handoff,
  });
});

for (const resolved of [
  { ...RESOLVED_MODEL, id: "organization/review-model.v2-newer" },
  { ...RESOLVED_MODEL, provider: "another-provider" },
]) {
  test(`one-shot review supplies no evidence to ${resolved.provider}/${resolved.id}`, SHELL_STUB_OPTIONS, async t => {
    // Arrange
    const review = await arrangeReviewer(t, { resolved });

    // Act and assert
    await assert.rejects(runOneShotReviewer(review), /^Error: One-shot verifier could not confirm the exact selected provider\/model$/);
    assert.deepEqual(await readCommands(review.cwd), [{ type: "get_state" }]);
  });
}

test("one-shot review pins OMP's existing effective effort instead of running the automatic classifier", SHELL_STUB_OPTIONS, async t => {
  // Arrange
  const review = await arrangeReviewer(t, { configuredThinkingLevel: "auto" });

  // Act
  await runOneShotReviewer(review);

  // Assert
  const commands = await readCommands(review.cwd);
  assert.deepEqual(commands.slice(0, 3), [
    { type: "get_state" },
    { type: "set_thinking_level", level: "medium" },
    { type: "get_state" },
  ]);
  assert.equal(commands[4].type, "prompt");
});

test("one-shot review refuses a model whose effective effort differs from the caller's explicit effort", SHELL_STUB_OPTIONS, async t => {
  // Arrange
  const review = await arrangeReviewer(t, { configuredThinkingLevel: "medium" });

  // Act and assert
  await assert.rejects(
    runOneShotReviewer({ ...review, model: `${review.model}:high` }),
    /^Error: One-shot verifier could not confirm the exact selected effort$/,
  );
  assert.deepEqual(await readCommands(review.cwd), [{ type: "get_state" }]);
});

test("one-shot review refuses a session with writable extension tools in its active roster", SHELL_STUB_OPTIONS, async t => {
  // Arrange
  const review = await arrangeReviewer(t, { tools: ["bash", "extension-write"] });

  // Act and assert
  await assert.rejects(runOneShotReviewer(review), /^Error: One-shot verifier could not confirm an idle Bash-only session$/);
  assert.deepEqual(await readCommands(review.cwd), [{ type: "get_state" }]);
});

test("one-shot review discards content from a failed OMP prompt", SHELL_STUB_OPTIONS, async t => {
  // Arrange
  const review = await arrangeReviewer(t, { status: "error" });

  // Act and assert
  await assert.rejects(runOneShotReviewer(review), /^Error: One-shot verifier prompt did not complete$/);
});

test("one-shot review treats exit failure after a completed turn as infrastructure failure", SHELL_STUB_OPTIONS, async t => {
  // Arrange
  const review = await arrangeReviewer(t, { exitCode: 7 });

  // Act and assert
  await assert.rejects(runOneShotReviewer(review), /^Error: One-shot verifier exited with status 7$/);
});
