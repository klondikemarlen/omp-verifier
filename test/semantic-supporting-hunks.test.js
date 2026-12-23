import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { completeSemanticEvaluation, readSemanticEvaluation } from "#root/omp-plugin/semantic-evaluations.js";
import { runAutomaticVerificationForPaths } from "#root/omp-plugin/verifications.js";

const CLI = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));
const CHECK_ID = "publisher:documentation";
const DOC = { path: "docs/retries.md", line: 1, quote: "Requests retry up to three times." };
const SOURCE = "src/retry.js";
const BEFORE = { path: SOURCE, line: 2, state: "deleted", quote: "export const retryLimit = 1;" };
const HEAD = { path: SOURCE, line: 3, state: "present", quote: "export const retryLimit = 3;" };
const SENTINEL = "// unchanged implementation sentinel";
const HEAD_COMMENT = "// Retry limit applies per request.";
const UNTRACKED = "src/format.js";

async function createDocumentationDelivery(t, { policy, before, after, symlinks = {} }) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-supporting-hunks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (path, content) => writeFile(join(root, path), content);
  const writeFiles = async (files) => {
    for (const [path, content] of Object.entries(files)) {
      await write(path, content);
    }
  };
  const packageDirectory = join(root, "plugins", "node_modules");
  const provider = "plugins/node_modules/publisher";
  await mkdir(join(root, provider), { recursive: true });
  await mkdir(join(root, "docs"));
  await mkdir(join(root, "src"));
  await write(
    `${provider}/package.json`,
    JSON.stringify({
      name: "publisher",
      version: "1.0.0",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: CHECK_ID,
            label: "Documentation accuracy",
            description: "Check documented retry behavior.",
            mode: "agentic",
            contract: "./contract.json",
            pathTriggers: policy.pathTriggers,
          },
        ],
      },
    }),
  );
  await write(`${provider}/standard.md`, `${policy.standard}\n`);
  await write(
    `${provider}/contract.json`,
    JSON.stringify({
      version: 1,
      standardId: CHECK_ID,
      source: "./standard.md",
      gold: policy.standard,
      requiredContext: policy.requiredContext,
      rubric: [
        {
          id: "accuracy",
          question: policy.question,
        },
      ],
    }),
  );

  await writeFiles(before);

  for (const [path, target] of Object.entries(symlinks)) {
    await symlink(target, join(root, path));
  }

  const git = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", root, ...args], {
      encoding: "utf8",
    }).trim();
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Supporting hunk tests");
  git("config", "user.email", "supporting-hunks@example.invalid");
  git("add", ".");
  git("commit", "--quiet", "-m", "record base files");
  const base = git("rev-parse", "HEAD");

  await writeFiles(after);
  git("add", "--", ...Object.keys(after));
  git("commit", "--quiet", "-m", "record delivery changes");
  const head = git("rev-parse", "HEAD");
  const prepare = async (reviewScope, options) => {
    const results = await runAutomaticVerificationForPaths({
      cwd: root,
      packageDirectory,
      baseRef: base,
      reviewScope,
      ...options,
    });
    return results.find((result) => result.id === CHECK_ID);
  };
  return { root, write, git, base, head, prepare };
}

function review(fixture, { reviewRequest }, options) {
  return readSemanticEvaluation({ cwd: fixture.root, requestPath: reviewRequest.path, ...options });
}

function assess(fixture, { reviewRequest }, options) {
  return completeSemanticEvaluation({
    cwd: fixture.root,
    requestPath: reviewRequest.path,
    assessment: {
      requestId: reviewRequest.requestId,
      status: "PASS",
      summary: "The documentation matches the shipped retry limit.",
      rationale: "The documentation and the new implementation both specify three retries; the old limit was one.",
      citations: [DOC, HEAD, BEFORE],
      ...options,
    },
  });
}

test("when a final documentation review requests supporting hunks, it can cite both sides without widening findings", async (t) => {
  // Arrange
  const fixture = await createDocumentationDelivery(t, {
    policy: {
      standard: "Document the retry limit implemented by the delivery.",
      pathTriggers: ["docs/*.md"],
      requiredContext: ["changed-code"],
      question: "Does the retry limit match?",
    },
    before: {
      [DOC.path]: "Requests retry once.\n",
      [SOURCE]: `${SENTINEL}\nexport const retryLimit = 1;\n`,
    },
    after: {
      [DOC.path]: "Requests retry up to three times.\n",
      [SOURCE]: `${SENTINEL}\n// Retry limit applies per request.\nexport const retryLimit = 3;\n`,
    },
  });
  const prepared = await fixture.prepare("final");

  // Act: renew the request with the changed implementation.
  const run = spawnSync(
    process.execPath,
    [CLI, "review", prepared.reviewRequest.path, "--context", SOURCE, "--reporter", "json"],
    { cwd: fixture.root, encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: join(fixture.root, "agent") } },
  );

  // Assert: supporting evidence is pinned and the selected scope is unchanged.
  assert.equal(prepared.status, "PENDING", prepared.evidence);
  assert.deepEqual(prepared.reviewRequest.scope.changedPaths, [DOC.path]);
  assert.deepEqual(prepared.reviewRequest.context.targetedContext, []);
  assert.doesNotMatch(JSON.stringify(prepared.reviewRequest.context), /export const retryLimit/);
  assert.equal(run.status, 0, run.stderr || run.stdout);
  const [renewed] = JSON.parse(run.stdout);
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  assert.notEqual(renewed.reviewRequest.requestId, prepared.reviewRequest.requestId);
  assert.deepEqual(renewed.reviewRequest.scope.changedPaths, [DOC.path]);
  const { targetedContext } = renewed.reviewRequest.context;
  assert.deepEqual(
    targetedContext.toSorted((a, b) => a.state.localeCompare(b.state)),
    [
      {
        path: SOURCE,
        state: "deleted",
        reference: `${fixture.base}:${SOURCE}`,
        source: "supporting-hunk",
        partial: true,
        startLine: 2,
        endLine: 2,
        content: { 2: BEFORE.quote },
      },
      {
        path: SOURCE,
        state: "present",
        reference: `${fixture.head}:${SOURCE}`,
        source: "supporting-hunk",
        partial: true,
        startLine: 2,
        endLine: 3,
        content: { 2: HEAD_COMMENT, 3: HEAD.quote },
      },
    ],
  );
  assert.doesNotMatch(JSON.stringify(renewed.reviewRequest.context), /unchanged implementation sentinel/);

  // Act and Assert: reject invalid assessments before applying the valid one.
  const wrongSide = await assess(fixture, renewed, { citations: [DOC, { ...HEAD, state: "deleted" }] });
  assert.equal(wrongSide.status, "BLOCKED");
  assert.match(wrongSide.evidence, /does not match the captured source excerpt/);

  const supportOnly = await assess(fixture, renewed, { citations: [HEAD, BEFORE] });
  assert.equal(supportOnly.status, "BLOCKED");
  assert.match(supportOnly.evidence, /changed (scope|hunk)|in-scope/);

  const supportFinding = await assess(fixture, renewed, {
    status: "FAIL",
    summary: "The new retry limit is too high.",
    rationale: "Increasing the retry limit causes unnecessary requests.",
    findings: [{ path: SOURCE, line: HEAD.line, summary: "Do not increase the retry limit." }],
  });
  assert.equal(supportFinding.status, "BLOCKED");
  assert.match(supportFinding.evidence, /finding.*(changed hunk|selected|scope|target)/i);

  const result = await assess(fixture, renewed);
  assert.equal(result.status, "PASS", result.evidence);
  const { path, line, quote } = HEAD;
  assert.deepEqual(result.citations, [
    { ...DOC, reference: `${fixture.head}:${DOC.path}` },
    { path, line, quote, reference: `${fixture.head}:${SOURCE}`, source: "supporting-hunk" },
    { ...BEFORE, reference: `${fixture.base}:${SOURCE}`, source: "supporting-hunk" },
  ]);
  assert.deepEqual(result.scope.changedPaths, [DOC.path]);
});

test("when a heading is inserted, the CLI returns the nearby declaration without making it a finding target", async (t) => {
  // Arrange
  const path = "src/retry.js";
  const heading = "// Retry policy";
  const declaration = "export const retryLimit = 3;";
  const original = `${declaration}\n// 2\n// 3\n// distant sentinel\n`;
  const fixture = await createDocumentationDelivery(t, {
    policy: {
      standard: "Headings must describe the declarations beneath them.",
      pathTriggers: ["src/*.js"],
      requiredContext: ["changed-code"],
      question: "Does the heading describe the declaration?",
    },
    before: { [path]: original },
    after: { [path]: `${heading}\n${original}` },
  });
  const prepared = await fixture.prepare("final");

  // Act
  const command = spawnSync(
    process.execPath,
    [CLI, "review", prepared.reviewRequest.path, "--surrounding", `present:${path}#L1`],
    { cwd: fixture.root, encoding: "utf8" },
  );
  assert.equal(command.status, 0, command.stderr || command.stdout);
  const [renewed] = JSON.parse(command.stdout);

  // Assert
  const [support] = renewed.reviewRequest.context.targetedContext;
  assert.equal(support.content[2], declaration);
  assert.equal(support.reference, `${fixture.head}:${path}`);
  assert.equal(support.endLine, 4);
  const citations = [
    { path, line: 1, quote: heading },
    { path, line: 2, quote: declaration },
  ];
  const invalid = await assess(fixture, renewed, {
    status: "FAIL",
    citations,
    findings: [{ path, line: 2, summary: "The declaration should be renamed." }],
  });
  assert.equal(invalid.status, "BLOCKED");
  const valid = await assess(fixture, renewed, {
    summary: "The heading labels retry policy.",
    rationale: "The declaration immediately below sets the retry limit.",
    citations,
  });
  assert.equal(valid.status, "PASS", valid.evidence);
  assert.equal(valid.citations[1].source, "supporting-hunk");
});

test("when hunk review receives unsupported selectors, it rejects them without replacing the request", async (t) => {
  // Arrange
  const fixture = await createDocumentationDelivery(t, {
    policy: {
      standard: "Document the retry limit implemented by the delivery.",
      pathTriggers: ["docs/*.md"],
      requiredContext: ["changed-code"],
      question: "Does the retry limit match?",
    },
    before: {
      [DOC.path]: "Requests retry once.\n",
      [SOURCE]: `${SENTINEL}\nexport const retryLimit = 1;\n`,
    },
    after: {
      [DOC.path]: "Requests retry up to three times.\n",
      [SOURCE]: `${SENTINEL}\n// Retry limit applies per request.\nexport const retryLimit = 3;\n`,
    },
  });
  const prepared = await fixture.prepare("commit");
  await fixture.write(UNTRACKED, "export const format = 'plain';\n");

  // Act and Assert: each rejected selector leaves the original request current.
  for (const options of [
    { contextPaths: [UNTRACKED] },
    { callerContextPaths: [SOURCE] },
    { externalContextPaths: [`https://raw.githubusercontent.com/example/project/${fixture.head}/${SOURCE}`] },
  ]) {
    const result = await review(fixture, prepared, options);
    assert.equal(result.status, "BLOCKED", JSON.stringify(options));
    assert.match(result.evidence, /context|supporting hunk|manual audit/i);
    assert.doesNotMatch(result.nextCheck, /--supporting-range/);
  }
  const retained = await review(fixture, prepared);

  // Assert
  assert.equal(prepared.status, "PENDING", prepared.evidence);
  assert.equal(retained.reviewRequest.requestId, prepared.reviewRequest.requestId);
  assert.deepEqual(retained.reviewRequest.context.targetedContext, []);
});

test("when supporting hunks exceed the changed-source byte limit, assessment remains blocked", async (t) => {
  // Arrange
  const largeSourceComment = `// ${"x".repeat(9_000)}`;
  const fixture = await createDocumentationDelivery(t, {
    policy: {
      standard: "Document the retry limit implemented by the delivery.",
      pathTriggers: ["docs/*.md"],
      requiredContext: ["changed-code"],
      question: "Does the retry limit match?",
    },
    before: {
      [DOC.path]: "Requests retry once.\n",
      [SOURCE]: `${SENTINEL}\nexport const retryLimit = 1; ${largeSourceComment}\n`,
    },
    after: {
      [DOC.path]: "Requests retry up to three times.\n",
      [SOURCE]: `${SENTINEL}\n// Retry limit applies per request.\nexport const retryLimit = 3; ${largeSourceComment}\n`,
    },
  });
  const prepared = await fixture.prepare("commit", { maxSourceBytes: 16_000 });

  // Act
  const renewed = await review(fixture, prepared, { contextPaths: [SOURCE] });

  // Assert: an unavailable supporting path also blocks a verdict.
  assert.equal(prepared.status, "PENDING", prepared.evidence);
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  assert.deepEqual(renewed.reviewRequest.context.missingContextPaths, [SOURCE]);
  assert.equal(
    renewed.reviewRequest.context.targetedContext.some((record) => record.content),
    false,
  );
  const result = await assess(fixture, renewed, { citations: [DOC] });
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /src\/retry\.js.*16000-byte|16000-byte.*src\/retry\.js/);
});

test("when support is dirty or falls outside a new commit tip, review cannot reuse it", async (t) => {
  // Arrange
  const headSource = `${SENTINEL}\n// Retry limit applies per request.\nexport const retryLimit = 3;\n`;
  const fixture = await createDocumentationDelivery(t, {
    policy: {
      standard: "Document the retry limit implemented by the delivery.",
      pathTriggers: ["docs/*.md"],
      requiredContext: ["changed-code"],
      question: "Does the retry limit match?",
    },
    before: {
      [DOC.path]: "Requests retry once.\n",
      [SOURCE]: `${SENTINEL}\nexport const retryLimit = 1;\n`,
    },
    after: {
      [DOC.path]: "Requests retry up to three times.\n",
      [SOURCE]: headSource,
    },
  });
  const prepared = await fixture.prepare("commit");
  const withSupport = await review(fixture, prepared, { contextPaths: [SOURCE] });

  await fixture.write(SOURCE, `${SENTINEL}\nexport const retryLimit = 99;\n`);

  // Act and Assert: a dirty supporting path blocks the verdict.
  const dirty = await assess(fixture, withSupport);
  assert.equal(prepared.status, "PENDING", prepared.evidence);
  assert.equal(withSupport.status, "PENDING", withSupport.evidence);
  assert.equal(dirty.status, "BLOCKED");
  assert.match(dirty.evidence, /working source differs from committed delivery at src\/retry\.js/);

  // Arrange: restore the support and make a new doc-only tip.
  await fixture.write(SOURCE, headSource);
  await fixture.write(DOC.path, `Retry policy: ${DOC.quote}\n`);
  fixture.git("add", DOC.path);
  fixture.git("commit", "--quiet", "-m", "clarify the retry policy wording");

  // Act and Assert: the old assessment renews without reusing supporting hunks.
  const renewed = await assess(fixture, withSupport);
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  assert.notEqual(renewed.reviewRequest.requestId, withSupport.reviewRequest.requestId);
  assert.equal(renewed.reviewRequest.scope.automatic.delivery.comparisonCommit, fixture.head);
  assert.deepEqual(renewed.reviewRequest.context.missingContextPaths, [SOURCE]);
  assert.equal(
    renewed.reviewRequest.context.targetedContext.some((record) => record.content),
    false,
  );

  const blocked = await assess(fixture, renewed, { citations: [DOC] });
  assert.equal(blocked.status, "BLOCKED");
  assert.match(blocked.evidence, /src\/retry\.js/);

  // Act and Assert: the unavailable selector can still be removed.
  const withoutSupport = await review(fixture, renewed, { removeContextPaths: [SOURCE] });
  assert.equal(withoutSupport.status, "PENDING", withoutSupport.evidence);
  assert.deepEqual(withoutSupport.reviewRequest.context.missingContextPaths, []);
  assert.deepEqual(withoutSupport.reviewRequest.context.targetedContext, []);
});

const PINNED_DEFAULTS = "src/retry-defaults.js";
const PINNED_DEFAULT_LINES = [
  "// Defaults for request handlers.",
  "export const retryLimit = 3;",
  "export const retryDelay = 250;",
  "// End of defaults.",
];
const DISTANT_NOTES = ["Retries are counted per request.", "Retry delays are measured in milliseconds."];

const RETRY_NOTES = [
  ...Array.from({ length: 68 }, (_, index) => `Retry example ${index + 1}.`),
  "Additional retry notes:",
  ...DISTANT_NOTES,
  "End of retry notes.",
  "",
].join("\n");
const RETRY_POLICY = {
  standard: "Document the retry limit implemented by the delivery.",
  pathTriggers: ["docs/*.md"],
  requiredContext: ["changed-code"],
  question: "Does the retry limit match?",
};

for (const reviewScope of ["commit", "final"]) {
  test(`when a blocked ${reviewScope} review adds public dependency lines, it can cite them without making them finding targets`, async (t) => {
    // Arrange
    const fixture = await createDocumentationDelivery(t, {
      policy: RETRY_POLICY,
      before: { [DOC.path]: "Requests do not retry.\n" },
      after: { [DOC.path]: `${DOC.quote}\n` },
    });
    const prepared = await fixture.prepare(reviewScope);
    const prior = await assess(fixture, prepared, {
      status: "BLOCKED",
      summary: "The dependency default is missing.",
      rationale: "The changed note does not establish the upstream default.",
      citations: [],
    });
    assert.equal(prior.evaluation.requestId, prepared.reviewRequest.requestId);

    const url = `https://raw.githubusercontent.com/example/dependency/${fixture.base}/defaults.js`;
    const external = { path: url, line: 2, quote: "export const retries = 3;" };

    for (const selector of [
      url,
      `${url.replace(fixture.base, "main")}#L2-L2`,
      `git+file://${fixture.root}?revision=${fixture.base}&path=defaults.js#L2-L2`,
      `${url.replace("https://", "https://secret@")}#L2-L2`,
    ]) {
      // Act
      const rejected = await review(fixture, prepared, { externalContextPaths: [selector] });

      // Assert
      assert.equal(rejected.status, "BLOCKED", selector);
      assert.match(rejected.evidence, /external context|external-context/);
    }

    // Arrange
    const selector = `${url}#L2-L2`;
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));

    // Act
    const missing = await review(fixture, prepared, { externalContextPaths: [selector] });

    // Assert
    assert.equal(missing.status, "BLOCKED");
    assert.match(missing.evidence, /404/);

    // Arrange
    fetch.mock.mockImplementation(async () => new Response(`// defaults\n${external.quote}\n`));

    // Act
    const renewed = await review(fixture, prepared, { externalContextPaths: [selector] });

    // Assert
    assert.equal(renewed.status, "PENDING", renewed.evidence);
    assert.equal(renewed.evaluation.supersededBy, renewed.reviewRequest.requestId);
    const [record] = renewed.reviewRequest.context.externalContext;
    assert.equal(record.revision, fixture.base);
    assert.equal(record.startLine, 2);
    assert.equal(record.endLine, 2);
    assert.equal(record.content, external.quote);
    assert.deepEqual(renewed.reviewRequest.scope.changedPaths, [DOC.path]);

    // Arrange
    const citations = [DOC, external];

    // Act
    const outside = await assess(fixture, renewed, {
      status: "FAIL",
      citations,
      findings: [{ path: url, line: 2, summary: "Change the dependency default." }],
    });

    // Assert
    assert.equal(outside.status, "BLOCKED");

    // Act
    const accepted = await assess(fixture, renewed, { citations });

    // Assert
    assert.equal(accepted.status, "PASS", accepted.evidence);
  });
}

function runRangeReview(fixture, { reviewRequest }, selectors = []) {
  const run = spawnSync(
    process.execPath,
    [
      CLI,
      "review",
      reviewRequest.path,
      "--reporter",
      "json",
      ...selectors.flatMap((selector) => ["--supporting-range", selector]),
    ],
    {
      cwd: fixture.root,
      encoding: "utf8",
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: join(fixture.root, "agent"),
      },
    },
  );
  const [reviewResult] = JSON.parse(run.stdout);
  return {
    exitCode: run.status,
    reviewResult,
  };
}

for (const reviewScope of ["commit", "final"]) {
  test(`when a ${reviewScope} review includes selected changed source under --context, it can retry with the same supporting ranges`, async (t) => {
    // Arrange
    const fixture = await createDocumentationDelivery(t, {
      policy: RETRY_POLICY,
      before: {
        [DOC.path]: `Requests retry once.\n${RETRY_NOTES}`,
        [PINNED_DEFAULTS]: `${PINNED_DEFAULT_LINES.join("\n")}\n`,
      },
      after: { [DOC.path]: `${DOC.quote}\n${RETRY_NOTES}` },
    });
    const prepared = await fixture.prepare(reviewScope);
    const redundantContext = `./${DOC.path}`;
    const noteRange = `${DOC.path}#L71-L72`;
    const limitRange = `${PINNED_DEFAULTS}#L2-L2`;
    const delayRange = `${PINNED_DEFAULTS}#L3-L3`;
    const supportingRanges = [noteRange, limitRange, delayRange];

    // Act: submit a batch with valid ranges and a redundant whole-path option.
    const rejected = spawnSync(
      process.execPath,
      [
        CLI,
        "review",
        prepared.reviewRequest.path,
        "--reporter",
        "text",
        "--supporting-range",
        noteRange,
        "--context",
        redundantContext,
        "--supporting-range",
        limitRange,
        "--supporting-range",
        delayRange,
      ],
      {
        cwd: fixture.root,
        encoding: "utf8",
        env: { ...process.env, PI_CODING_AGENT_DIR: join(fixture.root, "agent") },
      },
    );

    // Assert: the recovery identifies the original option and leaves the request untouched.
    assert.equal(rejected.status, 1, rejected.stderr || rejected.stdout);
    const rejectionText = rejected.stdout.replace(/\s+/g, " ");
    assert.match(rejectionText, /^BLOCKED\b/);
    assert.ok(rejectionText.includes(`--context "${redundantContext}"`));
    assert.match(rejectionText, /No part of this batch was admitted/);
    assert.ok(rejectionText.includes(`same current request (${prepared.reviewRequest.requestId})`));
    assert.match(rejectionText, /keep all other arguments, including any --supporting-range options/);
    assert.doesNotMatch(rejectionText, /request is unavailable|manual audit|prepare fresh verification/i);
    const { reviewResult: retained } = runRangeReview(fixture, prepared);
    assert.equal(retained.status, "PENDING", retained.evidence);
    assert.equal(retained.reviewRequest.path, prepared.reviewRequest.path);
    assert.equal(retained.reviewRequest.requestId, prepared.reviewRequest.requestId);
    assert.deepEqual(retained.reviewRequest.scope, prepared.reviewRequest.scope);
    assert.deepEqual(retained.reviewRequest.context.targetedContext, []);

    // Act: keep all three ranges and omit only the redundant context option.
    const { exitCode, reviewResult: renewed } = runRangeReview(fixture, retained, supportingRanges);

    // Assert: the retry admits the requested excerpts without altering finding scope.
    assert.equal(exitCode, 0, renewed.evidence);
    assert.equal(renewed.status, "PENDING", renewed.evidence);
    assert.deepEqual(renewed.reviewRequest.scope.changedPaths, [DOC.path]);
    assert.equal(renewed.reviewRequest.scope.findingMode, retained.reviewRequest.scope.findingMode);
    assert.deepEqual(renewed.reviewRequest.scope.automatic, retained.reviewRequest.scope.automatic);
    assert.deepEqual(renewed.reviewRequest.context.changedCode, retained.reviewRequest.context.changedCode);
    assert.deepEqual(
      Object.fromEntries(
        renewed.reviewRequest.context.targetedContext.map((record) => [record.selector, record.content]),
      ),
      {
        [noteRange]: { 71: DISTANT_NOTES[0], 72: DISTANT_NOTES[1] },
        [limitRange]: { 2: PINNED_DEFAULT_LINES[1] },
        [delayRange]: { 3: PINNED_DEFAULT_LINES[2] },
      },
    );
  });

  test(`when a ${reviewScope} review receives a range under --context, the same request can recover the rejected batch`, async (t) => {
    // Arrange
    const fixture = await createDocumentationDelivery(t, {
      policy: RETRY_POLICY,
      before: {
        [DOC.path]: `Requests retry once.\n${RETRY_NOTES}`,
        [PINNED_DEFAULTS]: `${PINNED_DEFAULT_LINES.join("\n")}\n`,
      },
      after: { [DOC.path]: `${DOC.quote}\n${RETRY_NOTES}` },
    });
    const prepared = await fixture.prepare(reviewScope);
    const docRange = `${DOC.path}#L71-L72`;
    const defaultRange = `${PINNED_DEFAULTS}#L2-L2`;

    // Act
    const rejected = spawnSync(
      process.execPath,
      [
        CLI,
        "review",
        prepared.reviewRequest.path,
        "--reporter",
        "text",
        "--supporting-range",
        defaultRange,
        "--context",
        docRange,
      ],
      {
        cwd: fixture.root,
        encoding: "utf8",
        env: { ...process.env, PI_CODING_AGENT_DIR: join(fixture.root, "agent") },
      },
    );
    const { reviewResult: retained } = runRangeReview(fixture, prepared);
    const { reviewResult: renewed } = runRangeReview(fixture, prepared, [defaultRange, docRange]);

    // Assert
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.match(rejected.stdout, /No part of this batch was admitted/);
    assert.ok(rejected.stdout.includes(`same current request (${prepared.reviewRequest.requestId})`));
    assert.ok(rejected.stdout.includes(`--supporting-range '${docRange}'`));
    assert.doesNotMatch(rejected.stdout, /request is unavailable|manual audit|prepare fresh verification/i);
    assert.equal(retained.reviewRequest.requestId, prepared.reviewRequest.requestId);
    assert.deepEqual(retained.reviewRequest.context.targetedContext, []);
    assert.equal(renewed.status, "PENDING", renewed.evidence);
    assert.deepEqual(renewed.reviewRequest.scope.changedPaths, [DOC.path]);
    assert.deepEqual(renewed.reviewRequest.context.changedCode, retained.reviewRequest.context.changedCode);
    assert.deepEqual(
      Object.fromEntries(
        renewed.reviewRequest.context.targetedContext.map((record) => [record.selector, record.content]),
      ),
      {
        [defaultRange]: { 2: PINNED_DEFAULT_LINES[1] },
        [docRange]: { 71: DISTANT_NOTES[0], 72: DISTANT_NOTES[1] },
      },
    );
  });

  test(`when a ${reviewScope} context batch mixes pinned and unavailable files, the reviewer can recover exact pinned lines`, async (t) => {
    // Arrange
    const fixture = await createDocumentationDelivery(t, {
      policy: RETRY_POLICY,
      before: {
        [DOC.path]: "Requests retry once.\n",
        [PINNED_DEFAULTS]: `${PINNED_DEFAULT_LINES.join("\n")}\n`,
      },
      after: { [DOC.path]: `${DOC.quote}\n` },
    });
    const prepared = await fixture.prepare(reviewScope);
    await fixture.write(PINNED_DEFAULTS, "export const retryLimit = 99;\n");
    const dependency = "node_modules/retry/index.d.ts";
    await mkdir(join(fixture.root, "node_modules/retry"), { recursive: true });
    await fixture.write(dependency, "export const privateDependency = true;\n");

    // Act: the unavailable dependency sorts before the tracked file.
    const rejected = spawnSync(
      process.execPath,
      [
        CLI,
        "review",
        prepared.reviewRequest.path,
        "--reporter",
        "text",
        "--context",
        `./${PINNED_DEFAULTS}`,
        "--context",
        dependency,
      ],
      {
        cwd: fixture.root,
        encoding: "utf8",
        env: { ...process.env, PI_CODING_AGENT_DIR: join(fixture.root, "agent") },
      },
    );

    // Assert: the operation failed without replacing the current request or returning source.
    assert.equal(rejected.status, 1, rejected.stderr || rejected.stdout);
    const rejectionText = rejected.stdout.replace(/\s+/g, " ");
    assert.match(rejectionText, /^BLOCKED\b/);
    assert.match(rejectionText, /same current request/);
    assert.ok(
      rejectionText.includes(`Not established as unchanged regular files in the pinned comparison: "${dependency}"`),
    );
    assert.ok(
      rejectionText.includes(`--supporting-range for the relevant selectors: "${PINNED_DEFAULTS}#Lstart-Lend"`),
    );
    assert.ok(!rejectionText.includes(`${dependency}#L`));
    assert.doesNotMatch(rejectionText, /manual audit|prepare fresh verification|export const/);
    const { reviewResult: retained } = runRangeReview(fixture, prepared);
    assert.equal(retained.reviewRequest.requestId, prepared.reviewRequest.requestId);
    assert.deepEqual(retained.reviewRequest.context.targetedContext, []);

    // Act: retry from that same request with the known line coordinates.
    const selector = `${PINNED_DEFAULTS}#L2-L2`;
    const { exitCode, reviewResult: renewed } = runRangeReview(fixture, prepared, [selector]);

    // Assert: only the selected committed line is admitted, without changing findings scope.
    assert.equal(exitCode, 0, renewed.evidence);
    assert.equal(renewed.status, "PENDING", renewed.evidence);
    assert.deepEqual(renewed.reviewRequest.scope.changedPaths, [DOC.path]);
    assert.deepEqual(renewed.reviewRequest.context.changedCode, retained.reviewRequest.context.changedCode);
    assert.deepEqual(renewed.reviewRequest.context.targetedContext, [
      {
        path: PINNED_DEFAULTS,
        state: "present",
        reference: `${fixture.head}:${PINNED_DEFAULTS}`,
        source: "supporting-hunk",
        selector,
        partial: true,
        startLine: 2,
        endLine: 2,
        content: { 2: PINNED_DEFAULT_LINES[1] },
      },
    ]);
  });
}

test("when a completed BLOCKED review receives new pinned ranges, it renews without widening finding scope", async (t) => {
  // Arrange
  const fixture = await createDocumentationDelivery(t, {
    policy: RETRY_POLICY,
    before: {
      [DOC.path]: `Requests retry once.\n${RETRY_NOTES}`,
      [PINNED_DEFAULTS]: `${PINNED_DEFAULT_LINES.join("\n")}\n`,
    },
    after: {
      [DOC.path]: `${DOC.quote}\n${RETRY_NOTES}`,
    },
  });
  const prepared = await fixture.prepare("final");
  const distantSelector = `${DOC.path}#L71-L72`;
  const defaultsSelector = `${PINNED_DEFAULTS}#L2-L3`;
  const { reviewResult: withNotes } = runRangeReview(fixture, prepared, [distantSelector]);
  const prior = await assess(fixture, withNotes, {
    status: "BLOCKED",
    summary: "The retry default is still unknown.",
    rationale: "The notes confirm the unit of measurement but not the default.",
    citations: [],
  });
  assert.equal(prior.status, "BLOCKED", prior.evidence);

  await fixture.write(PINNED_DEFAULTS, "export const retryLimit = 99;\n");

  // Act
  const { reviewResult: duplicate } = runRangeReview(fixture, withNotes, [distantSelector, distantSelector]);

  // Assert
  assert.equal(duplicate.status, "BLOCKED", duplicate.evidence);
  assert.equal(duplicate.evaluation.requestId, prior.evaluation.requestId);
  assert.equal(duplicate.summary, prior.summary);

  // Act
  const { exitCode, reviewResult: renewed } = runRangeReview(fixture, withNotes, [defaultsSelector, distantSelector]);

  // Assert
  assert.equal(exitCode, 0, renewed.evidence);
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  assert.notEqual(renewed.reviewRequest.requestId, withNotes.reviewRequest.requestId);
  assert.equal(renewed.evaluation.supersededBy, renewed.reviewRequest.requestId);
  assert.deepEqual(renewed.reviewRequest.scope.changedPaths, [DOC.path]);
  assert.deepEqual(renewed.reviewRequest.context.changedCode, withNotes.reviewRequest.context.changedCode);
  const reviewedExcerpts = renewed.reviewRequest.context.targetedContext
    .map(({ reference, content }) => ({
      reference,
      content,
    }))
    .sort((left, right) => left.reference.localeCompare(right.reference));
  assert.deepEqual(reviewedExcerpts, [
    {
      reference: `${fixture.head}:${DOC.path}`,
      content: {
        71: DISTANT_NOTES[0],
        72: DISTANT_NOTES[1],
      },
    },
    {
      reference: `${fixture.head}:${PINNED_DEFAULTS}`,
      content: {
        2: PINNED_DEFAULT_LINES[1],
        3: PINNED_DEFAULT_LINES[2],
      },
    },
  ]);
  const { reviewResult: history } = runRangeReview(fixture, withNotes);
  assert.equal(history.status, "SUPERSEDED", history.evidence);
  assert.equal(history.historicalResult.summary, prior.summary);

  // Arrange
  const supportCitations = [
    {
      path: DOC.path,
      line: 71,
      quote: DISTANT_NOTES[0],
    },
    {
      path: PINNED_DEFAULTS,
      line: 2,
      quote: PINNED_DEFAULT_LINES[1],
    },
  ];
  const citations = [DOC, ...supportCitations];

  for (const { path, line } of supportCitations) {
    // Act
    const rejected = await assess(fixture, renewed, {
      status: "FAIL",
      rationale: "The location should identify the retry limit.",
      citations,
      findings: [
        {
          path,
          line,
          summary: "State the retry limit here.",
        },
      ],
    });

    // Assert
    assert.equal(rejected.status, "BLOCKED");
    assert.match(rejected.evidence, /finding.*(changed hunk|selected|scope|target)/i);
  }

  // Act
  const accepted = await assess(fixture, renewed, {
    rationale: "The shipped default of three retries agrees with the changed documentation.",
    citations,
  });

  // Assert
  assert.equal(accepted.status, "PASS", accepted.evidence);
  assert.deepEqual(
    accepted.citations.slice(1),
    supportCitations.map((citation) => ({
      ...citation,
      reference: `${fixture.head}:${citation.path}`,
      source: "supporting-hunk",
    })),
  );
});

for (const { reviewScope, invalidLines, limit } of [
  { reviewScope: "commit", invalidLines: "L71-L135", limit: /64-line limit/ },
  { reviewScope: "final", invalidLines: "L71-L74", limit: /line count at the pinned head: 73/ },
]) {
  test(`when a ${reviewScope} review rejects an invalid supporting range (${invalidLines}), correcting it on the same request recovers the batch`, async (t) => {
    // Arrange
    const fixture = await createDocumentationDelivery(t, {
      policy: RETRY_POLICY,
      before: {
        [DOC.path]: `Requests retry once.\n${RETRY_NOTES}`,
        [PINNED_DEFAULTS]: `${PINNED_DEFAULT_LINES.join("\n")}\n`,
      },
      after: { [DOC.path]: `${DOC.quote}\n${RETRY_NOTES}` },
    });
    const prepared = await fixture.prepare(reviewScope);
    const existingRange = `${PINNED_DEFAULTS}#L1-L1`;
    const { reviewResult: current } = runRangeReview(fixture, prepared, [existingRange]);
    assert.equal(current.status, "PENDING", current.evidence);

    const limitRange = `${PINNED_DEFAULTS}#L2-L2`;
    const delayRange = `${PINNED_DEFAULTS}#L3-L3`;
    const invalidRange = `${DOC.path}#${invalidLines}`;
    const correctedRange = `${DOC.path}#L71-L72`;

    // Act
    const { exitCode, reviewResult: rejected } = runRangeReview(fixture, current, [
      limitRange,
      invalidRange,
      delayRange,
    ]);

    // Assert
    assert.equal(exitCode, 1, rejected.evidence);
    assert.equal(rejected.status, "BLOCKED");
    assert.ok(rejected.evidence.includes(`--supporting-range "${invalidRange}"`));
    assert.match(rejected.evidence, limit);
    assert.match(rejected.evidence, /No part of this batch was admitted/);
    assert.ok(rejected.nextCheck.includes(`same current request (${current.reviewRequest.requestId})`));
    assert.match(
      rejected.nextCheck,
      /Correct only the identified --supporting-range option and keep the other arguments unchanged/,
    );
    assert.match(rejected.nextCheck, /Do not use --remove-context for unadmitted selectors/);

    const { reviewResult: retained } = runRangeReview(fixture, current);
    assert.equal(retained.status, "PENDING", retained.evidence);
    assert.equal(retained.reviewRequest.requestId, current.reviewRequest.requestId);
    assert.equal(retained.reviewRequest.path, current.reviewRequest.path);
    assert.deepEqual(retained.reviewRequest.scope, current.reviewRequest.scope);
    assert.deepEqual(retained.reviewRequest.context.targetedContext, current.reviewRequest.context.targetedContext);

    // Act
    const { reviewResult: renewed } = runRangeReview(fixture, current, [limitRange, correctedRange, delayRange]);

    // Assert
    assert.equal(renewed.status, "PENDING", renewed.evidence);
    assert.deepEqual(renewed.reviewRequest.scope.changedPaths, retained.reviewRequest.scope.changedPaths);
    assert.equal(renewed.reviewRequest.scope.findingMode, retained.reviewRequest.scope.findingMode);
    assert.deepEqual(renewed.reviewRequest.scope.automatic, retained.reviewRequest.scope.automatic);
    assert.deepEqual(renewed.reviewRequest.context.changedCode, retained.reviewRequest.context.changedCode);
    assert.deepEqual(
      Object.fromEntries(
        renewed.reviewRequest.context.targetedContext.map((record) => [record.selector, record.content]),
      ),
      {
        [existingRange]: { 1: PINNED_DEFAULT_LINES[0] },
        [limitRange]: { 2: PINNED_DEFAULT_LINES[1] },
        [correctedRange]: { 71: DISTANT_NOTES[0], 72: DISTANT_NOTES[1] },
        [delayRange]: { 3: PINNED_DEFAULT_LINES[2] },
      },
    );
  });
}

test("when pinned range selections are invalid, review rejects them without replacing the request", async (t) => {
  // Arrange
  const symlinkPath = "src/defaults-link.js";
  const binaryPath = "src/defaults.bin";
  const untrackedPath = "src/local-defaults.js";
  const fixture = await createDocumentationDelivery(t, {
    policy: RETRY_POLICY,
    before: {
      [DOC.path]: "Requests retry once.\n",
      [PINNED_DEFAULTS]: `${PINNED_DEFAULT_LINES.join("\n")}\n`,
      [binaryPath]: "first line looks like text\n\x00binary payload\n",
    },
    after: {
      [DOC.path]: `${DOC.quote}\n`,
    },
    symlinks: {
      [symlinkPath]: "retry-defaults.js",
    },
  });
  const prepared = await fixture.prepare("commit");
  await fixture.write(untrackedPath, "Local-only value.\n");
  const validSelector = `${PINNED_DEFAULTS}#L2-L2`;
  const invalidSelectors = [
    PINNED_DEFAULTS,
    `${PINNED_DEFAULTS}#L3-L2`,
    `src/../${PINNED_DEFAULTS}#L1-L1`,
    `${symlinkPath}#L1-L1`,
    `${binaryPath}#L1-L1`,
    `${untrackedPath}#L1-L1`,
  ];

  for (const selector of invalidSelectors) {
    // Act
    const { exitCode, reviewResult: rejected } = runRangeReview(fixture, prepared, [validSelector, selector]);

    // Assert
    assert.equal(exitCode, 1, selector);
    assert.match(rejected.evidence, /--supporting-range/, selector);
    assert.equal(rejected.summary, "Semantic request is unavailable", selector);
  }

  const { reviewResult: retained } = runRangeReview(fixture, prepared);
  assert.equal(retained.reviewRequest.requestId, prepared.reviewRequest.requestId);
  assert.deepEqual(retained.reviewRequest.context.targetedContext, []);
});

test("when a pinned range request reaches eight selectors and a 64-line range, review accepts it but rejects a ninth selector", async (t) => {
  // Arrange
  const fixture = await createDocumentationDelivery(t, {
    policy: RETRY_POLICY,
    before: {
      [DOC.path]: `Requests retry once.\n${RETRY_NOTES}`,
    },
    after: {
      [DOC.path]: `${DOC.quote}\n${RETRY_NOTES}`,
    },
  });
  const prepared = await fixture.prepare("commit");
  const selectors = [
    `${DOC.path}#L2-L65`,
    ...Array.from({ length: 7 }, (_, index) => {
      const line = index + 66;
      return `${DOC.path}#L${line}-L${line}`;
    }),
  ];

  // Act
  const { reviewResult: tooMany } = runRangeReview(fixture, prepared, [...selectors, `${DOC.path}#L73-L73`]);

  // Assert
  assert.equal(tooMany.status, "BLOCKED", tooMany.evidence);
  assert.match(tooMany.evidence, /\b8\b/);

  // Act
  const { reviewResult: accepted } = runRangeReview(fixture, prepared, selectors);

  // Assert
  assert.equal(accepted.status, "PENDING", accepted.evidence);
  const { targetedContext } = accepted.reviewRequest.context;
  assert.deepEqual(
    targetedContext.map((record) => record.startLine).sort((left, right) => left - right),
    [2, 66, 67, 68, 69, 70, 71, 72],
  );
  const largest = targetedContext.find((record) => record.startLine === 2);
  assert.equal(Object.keys(largest.content).length, 64);
  assert.equal(largest.content[65], "Retry example 64.");
});

test("when pinned ranges span files, review enforces one 16,000-byte evidence budget", async (t) => {
  // Arrange
  const firstPath = "src/first-policy.txt";
  const secondPath = "src/second-policy.txt";
  const extraPath = "src/retry-mode.txt";
  const fixture = await createDocumentationDelivery(t, {
    policy: RETRY_POLICY,
    before: {
      [DOC.path]: "Requests retry once.\n",
      [firstPath]: `${"x".repeat(8_000)}\n`,
      [secondPath]: `${"é".repeat(4_000)}\n`,
      [extraPath]: "y\n",
    },
    after: {
      [DOC.path]: `${DOC.quote}\n`,
    },
  });
  const prepared = await fixture.prepare("commit");

  // Act
  const { reviewResult: atLimit } = runRangeReview(fixture, prepared, [`${firstPath}#L1-L1`, `${secondPath}#L1-L1`]);

  // Assert
  assert.equal(atLimit.status, "PENDING", atLimit.evidence);
  assert.deepEqual(atLimit.reviewRequest.context.missingContextPaths, []);
  assert.deepEqual(
    atLimit.reviewRequest.context.targetedContext.map((record) => Buffer.byteLength(record.content[1])),
    [8_000, 8_000],
  );

  // Act
  const { reviewResult: rejected } = runRangeReview(fixture, atLimit, [`${extraPath}#L1-L1`]);

  // Assert
  assert.equal(rejected.status, "BLOCKED", rejected.evidence);
  assert.match(rejected.evidence, /--supporting-range.*byte.*evidence allowance/i);

  const { reviewResult: retained } = runRangeReview(fixture, atLimit);
  assert.equal(retained.reviewRequest.requestId, atLimit.reviewRequest.requestId);
  assert.deepEqual(retained.reviewRequest.context.targetedContext, atLimit.reviewRequest.context.targetedContext);
});
