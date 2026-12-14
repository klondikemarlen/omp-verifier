import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { runOneShotReviewer } from "#root/omp-plugin/one-shot-reviewer-process.js";

const SHELL_STUB_OPTIONS = { skip: process.platform === "win32" };
const SELECTOR = "example-provider/organization/review-model.v2";
const RESOLVED_MODEL = { provider: "example-provider", id: "organization/review-model.v2" };
const SESSION_STATS = {
  sessionId: "isolated-session",
  sessionFile: "/private/session-path",
  userMessages: 1,
  assistantMessages: 3,
  toolCalls: 2,
  toolResults: 2,
  totalMessages: 6,
  tokens: { input: 191, output: 28, cacheRead: 440, cacheWrite: 0, total: 659, reasoning: 9 },
  premiumRequests: 0,
  cost: 0.01,
  contextUsage: { tokens: 909 },
};

async function arrangeReviewer(
  t,
  {
    resolved = RESOLVED_MODEL,
    tools = ["bash"],
    configuredThinkingLevel = "medium",
    status = "completed",
    sessionSettled = true,
    promptAccepted = true,
    statsResponse = SESSION_STATS,
    exitCode = 0,
  } = {},
) {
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
  await writeFile(
    join(cwd, "omp"),
    `#!/usr/bin/env node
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
  const { type, id, message, level, events } = JSON.parse(line);
  appendFileSync('commands.jsonl', JSON.stringify({ type, message, level, events }) + '\\n');
  const response = { type: 'response', id, command: type, success: true };
  if (type === 'get_state') response.data = {
    model: ${JSON.stringify(resolved)},
    isStreaming: false,
    dumpTools: ${JSON.stringify(tools.map((name) => ({ name })))},
    configuredThinkingLevel,
    thinkingLevel,
  };
  if (type === 'set_thinking_level') configuredThinkingLevel = level;
  if (type === 'get_session_stats') {
    const stats = ${JSON.stringify(statsResponse)};
    if (stats === 'unresponsive') {
      // Simulate a command stuck draining after EOF. A failing implementation cannot hang the test suite.
      setTimeout(() => process.exit(93), 2500);
      return;
    }
    if (stats === 'silent') return;
    if (stats === 'unsupported') {
      response.success = false;
      response.error = 'Unknown command';
    } else {
      const unrelated = { tokens: { input: 9, output: 8, cacheRead: 7, cacheWrite: 6 } };
      console.log(JSON.stringify({ ...response, id: 'other-request', data: unrelated }));
      console.log(JSON.stringify({ ...response, command: 'get_state', data: unrelated }));
      response.data = stats;
    }
  }
  if (type === 'prompt' && !${JSON.stringify(promptAccepted)}) {
    console.log(JSON.stringify({ ...response, success: false, error: 'private reviewer content' }));
    return;
  }
  console.log(JSON.stringify(response));
  if (type === 'prompt') {
    console.log('PASS from model prose; private reviewer content');
    console.error('private reviewer stderr');
    console.log(JSON.stringify({
      type: 'prompt_result', id, status: ${JSON.stringify(status)}, agentInvoked: true,
      sessionSettled: ${JSON.stringify(sessionSettled)},
      error: { message: 'private reviewer content' },
    }));
  }
});
process.exitCode = ${exitCode};
`,
    { mode: 0o700 },
  );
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
  return (await readFile(join(cwd, "commands.jsonl"), "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test(
  "one-shot review checks the route before giving one protected OMP process its exact request",
  SHELL_STUB_OPTIONS,
  async (t) => {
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
    assert.ok(
      !launch.args.some((arg) => /^--(?:advisor|no-tools|no-extensions|auto-approve|approval-mode)(?:=|$)/.test(arg)),
    );
    assert.ok(
      !launch.args.some(
        (arg) =>
          arg.includes(review.requestPath) || arg.includes(review.coordinator) || arg.includes(review.leaseOwner),
      ),
    );
    const instructions = launch.args.find((arg) => arg.startsWith("--append-system-prompt="));
    assert.match(instructions, /earlier pages.*already delivered/);
    const commands = await readCommands(review.cwd);
    assert.deepEqual(
      commands.map((command) => command.type),
      ["get_state", "set_event_filter", "prompt"],
    );
    assert.deepEqual(commands[1].events, []);
    assert.deepEqual(JSON.parse(commands[2].message.split("\n")[1]), {
      reviewTarget: review.reviewTarget,
      taskContext: review.handoff,
    });
  },
);

test("one-shot review reports only the matched cumulative session token counters", SHELL_STUB_OPTIONS, async (t) => {
  // Arrange
  const review = await arrangeReviewer(t);
  const usage = [];

  // Act
  const result = await runOneShotReviewer({ ...review, onUsage: (counts) => usage.push(counts) });

  // Assert
  assert.equal(result, undefined);
  assert.deepEqual(usage, [{ input: 191, output: 28, cacheRead: 440, cacheWrite: 0 }]);
  const commands = await readCommands(review.cwd);
  assert.deepEqual(
    commands.map((command) => command.type),
    ["get_state", "set_event_filter", "prompt", "get_session_stats"],
  );
  assert.deepEqual(commands[1].events, []);
});

for (const [scenario, statsResponse] of [
  ["no response", "silent"],
  ["an unsupported command", "unsupported"],
  ["missing token counters", { ...SESSION_STATS, tokens: undefined }],
  ["a missing cache counter", { ...SESSION_STATS, tokens: { ...SESSION_STATS.tokens, cacheWrite: undefined } }],
  ["a nonnumeric token counter", { ...SESSION_STATS, tokens: { ...SESSION_STATS.tokens, cacheRead: "440" } }],
  ["an invalid token counter", { ...SESSION_STATS, tokens: { ...SESSION_STATS.tokens, output: -1 } }],
  ["a reported count of calls missing usage", { ...SESSION_STATS, tokensMissingCalls: 1 }],
  ["a malformed count of calls missing usage", { ...SESSION_STATS, tokensMissingCalls: null }],
  [
    "an ambiguous all-zero token total",
    { ...SESSION_STATS, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  ],
]) {
  test(`one-shot review leaves usage unknown with ${scenario}`, SHELL_STUB_OPTIONS, async (t) => {
    // Arrange
    const review = await arrangeReviewer(t, { statsResponse });
    const usage = [];

    // Act
    const result = await runOneShotReviewer({ ...review, onUsage: (counts) => usage.push(counts) });

    // Assert
    assert.equal(result, undefined);
    assert.deepEqual(usage, []);
  });
}

test(
  "one-shot review leaves usage unknown when the prompt result reports unfinished session work",
  SHELL_STUB_OPTIONS,
  async (t) => {
    // Arrange
    const review = await arrangeReviewer(t, { sessionSettled: false });
    const usage = [];

    // Act
    const result = await runOneShotReviewer({ ...review, onUsage: (counts) => usage.push(counts) });

    // Assert
    assert.equal(result, undefined);
    assert.deepEqual(usage, []);
    assert.equal((await readCommands(review.cwd)).at(-1).type, "prompt");
  },
);

test(
  "one-shot review reports a dispatch error when optional stats prevent a clean OMP exit",
  SHELL_STUB_OPTIONS,
  async (t) => {
    // Arrange
    const review = await arrangeReviewer(t, { statsResponse: "unresponsive" });
    const usage = [];

    // Act and assert
    await assert.rejects(
      runOneShotReviewer({ ...review, onUsage: (counts) => usage.push(counts) }),
      /^Error: One-shot verifier did not exit after requesting optional session stats$/,
    );
    assert.deepEqual(usage, []);
    assert.equal((await readCommands(review.cwd)).at(-1).type, "get_session_stats");
  },
);

test("one-shot review completes when the optional usage observer rejects", SHELL_STUB_OPTIONS, async (t) => {
  // Arrange
  const review = await arrangeReviewer(t);

  // Act and assert
  const result = await runOneShotReviewer({
    ...review,
    onUsage: async () => {
      throw new Error("Observer failed");
    },
  });
  assert.equal(result, undefined);
});

for (const resolved of [
  { ...RESOLVED_MODEL, id: "organization/review-model.v2-newer" },
  { ...RESOLVED_MODEL, provider: "another-provider" },
]) {
  test(`one-shot review supplies no evidence to ${resolved.provider}/${resolved.id}`, SHELL_STUB_OPTIONS, async (t) => {
    // Arrange
    const review = await arrangeReviewer(t, { resolved });

    // Act and assert
    await assert.rejects(
      runOneShotReviewer(review),
      /^Error: One-shot verifier could not confirm the exact selected provider\/model$/,
    );
    assert.deepEqual(await readCommands(review.cwd), [{ type: "get_state" }]);
  });
}

test(
  "one-shot review pins OMP's existing effective effort instead of running the automatic classifier",
  SHELL_STUB_OPTIONS,
  async (t) => {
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
  },
);

test(
  "one-shot review refuses a model whose effective effort differs from the caller's explicit effort",
  SHELL_STUB_OPTIONS,
  async (t) => {
    // Arrange
    const review = await arrangeReviewer(t, { configuredThinkingLevel: "medium" });

    // Act and assert
    await assert.rejects(
      runOneShotReviewer({ ...review, model: `${review.model}:high` }),
      /^Error: One-shot verifier could not confirm the exact selected effort$/,
    );
    assert.deepEqual(await readCommands(review.cwd), [{ type: "get_state" }]);
  },
);

test(
  "one-shot review refuses a session with writable extension tools in its active roster",
  SHELL_STUB_OPTIONS,
  async (t) => {
    // Arrange
    const review = await arrangeReviewer(t, { tools: ["bash", "extension-write"] });

    // Act and assert
    await assert.rejects(
      runOneShotReviewer(review),
      /^Error: One-shot verifier could not confirm an idle Bash-only session$/,
    );
    assert.deepEqual(await readCommands(review.cwd), [{ type: "get_state" }]);
  },
);

test("one-shot review reports usage but discards content from a failed OMP prompt", SHELL_STUB_OPTIONS, async (t) => {
  // Arrange
  const review = await arrangeReviewer(t, { status: "error" });
  const usage = [];

  // Act and assert
  await assert.rejects(
    runOneShotReviewer({ ...review, onUsage: (counts) => usage.push(counts) }),
    /^Error: One-shot verifier prompt did not complete$/,
  );
  assert.deepEqual(usage, [{ input: 191, output: 28, cacheRead: 440, cacheWrite: 0 }]);
  assert.equal((await readCommands(review.cwd)).at(-1).type, "get_session_stats");
});

test(
  "one-shot review does not collect usage when OMP rejects the prompt before a result frame",
  SHELL_STUB_OPTIONS,
  async (t) => {
    // Arrange
    const review = await arrangeReviewer(t, { promptAccepted: false });
    const usage = [];

    // Act and assert
    await assert.rejects(
      runOneShotReviewer({ ...review, onUsage: (counts) => usage.push(counts) }),
      /^Error: One-shot verifier prompt did not complete$/,
    );
    assert.deepEqual(usage, []);
    assert.equal((await readCommands(review.cwd)).at(-1).type, "prompt");
  },
);

test(
  "one-shot review treats exit failure after a completed turn as infrastructure failure",
  SHELL_STUB_OPTIONS,
  async (t) => {
    // Arrange
    const review = await arrangeReviewer(t, { exitCode: 7 });
    const usage = [];

    // Act and assert
    await assert.rejects(
      runOneShotReviewer({ ...review, onUsage: (counts) => usage.push(counts) }),
      /^Error: One-shot verifier exited with status 7$/,
    );
    assert.deepEqual(usage, [{ input: 191, output: 28, cacheRead: 440, cacheWrite: 0 }]);
  },
);
