import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
const UNRELATED = "src/format.js";

async function createDocumentationDelivery(t, { policy, before, after }) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-supporting-hunks-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (path, content) => writeFile(join(root, path), content);
  const writeFiles = async files => {
    for (const [path, content] of Object.entries(files)) {
      await write(path, content);
    }
  };
  const packageDirectory = join(root, "plugins", "node_modules");
  const provider = "plugins/node_modules/publisher";
  await mkdir(join(root, provider), { recursive: true });
  await mkdir(join(root, "docs"));
  await mkdir(join(root, "src"));
  await write(`${provider}/package.json`, JSON.stringify({
    name: "publisher",
    version: "1.0.0",
    omp: {
      extensions: ["./index.js"],
      verifications: [{
        id: CHECK_ID,
        label: "Documentation accuracy",
        description: "Check documented retry behavior.",
        mode: "agentic",
        contract: "./contract.json",
        pathTriggers: policy.pathTriggers,
      }],
    },
  }));
  await write(`${provider}/standard.md`, `${policy.standard}\n`);
  await write(`${provider}/contract.json`, JSON.stringify({
    version: 1,
    standardId: CHECK_ID,
    source: "./standard.md",
    gold: policy.standard,
    requiredContext: policy.requiredContext,
    rubric: [{
      id: "accuracy",
      question: policy.question,
    }],
  }));

  await writeFiles(before);
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", root, ...args], {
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
      cwd: root, packageDirectory, baseRef: base, reviewScope, ...options,
    });
    return results.find(result => result.id === CHECK_ID);
  };
  return { root, write, git, base, head, prepare };
}

function review(fixture, { reviewRequest }, options) {
  return readSemanticEvaluation({ cwd: fixture.root, requestPath: reviewRequest.path, ...options });
}

function assess(fixture, { reviewRequest }, options) {
  return completeSemanticEvaluation({
    cwd: fixture.root, requestPath: reviewRequest.path, assessment: {
      requestId: reviewRequest.requestId,
      status: "PASS",
      summary: "The documentation matches the shipped retry limit.",
      rationale: "The documentation and the new implementation both specify three retries; the old limit was one.",
      citations: [DOC, HEAD, BEFORE],
      ...options,
    },
  });
}

test("when a final documentation review requests supporting hunks, it can cite both sides without widening findings", async t => {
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
  const run = spawnSync(process.execPath, [
    CLI, "review", prepared.reviewRequest.path, "--context", SOURCE, "--reporter", "json",
  ], { cwd: fixture.root, encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: join(fixture.root, "agent") } });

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
  assert.deepEqual(targetedContext.toSorted((a, b) => a.state.localeCompare(b.state)), [{
    path: SOURCE, state: "deleted", reference: `${fixture.base}:${SOURCE}`, source: "supporting-hunk",
    partial: true, startLine: 2, endLine: 2, content: { 2: BEFORE.quote },
  }, {
    path: SOURCE, state: "present", reference: `${fixture.head}:${SOURCE}`, source: "supporting-hunk",
    partial: true, startLine: 2, endLine: 3, content: { 2: HEAD_COMMENT, 3: HEAD.quote },
  }]);
  assert.doesNotMatch(JSON.stringify(renewed.reviewRequest.context), /unchanged implementation sentinel/);

  // Act and assert: reject invalid assessments before applying the valid one.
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

test("when a heading is inserted, the CLI returns the nearby declaration without making it a finding target", async t => {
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
  const command = spawnSync(process.execPath, [
    CLI, "review", prepared.reviewRequest.path, "--surrounding", `present:${path}#L1`,
  ], { cwd: fixture.root, encoding: "utf8" });
  assert.equal(command.status, 0, command.stderr || command.stdout);
  const [renewed] = JSON.parse(command.stdout);

  // Assert
  const [support] = renewed.reviewRequest.context.targetedContext;
  assert.equal(support.content[2], declaration);
  assert.equal(support.reference, `${fixture.head}:${path}`);
  assert.equal(support.endLine, 4);
  const citations = [{ path, line: 1, quote: heading }, { path, line: 2, quote: declaration }];
  const invalid = await assess(fixture, renewed, {
    status: "FAIL", citations, findings: [{ path, line: 2, summary: "The declaration should be renamed." }],
  });
  assert.equal(invalid.status, "BLOCKED");
  const valid = await assess(fixture, renewed, {
    summary: "The heading labels retry policy.", rationale: "The declaration immediately below sets the retry limit.", citations,
  });
  assert.equal(valid.status, "PASS", valid.evidence);
  assert.equal(valid.citations[1].source, "supporting-hunk");
});

test("when hunk review receives unsupported selectors, it rejects them without replacing the request", async t => {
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
      [UNRELATED]: "export const format = 'plain';\n",
    },
    after: {
      [DOC.path]: "Requests retry up to three times.\n",
      [SOURCE]: `${SENTINEL}\n// Retry limit applies per request.\nexport const retryLimit = 3;\n`,
    },
  });
  const prepared = await fixture.prepare("commit");

  // Act and assert: each rejected selector leaves the original request current.
  for (const options of [
    { contextPaths: [UNRELATED] },
    { contextPaths: [`${SOURCE}#L1-L3`] },
    { callerContextPaths: [SOURCE] },
    { externalContextPaths: [`https://raw.githubusercontent.com/example/project/${fixture.head}/${SOURCE}`] },
  ]) {
    const result = await review(fixture, prepared, options);
    assert.equal(result.status, "BLOCKED", JSON.stringify(options));
    assert.match(result.evidence, /context|supporting hunk|manual audit/i);
  }
  const retained = await review(fixture, prepared);

  // Assert
  assert.equal(prepared.status, "PENDING", prepared.evidence);
  assert.equal(retained.reviewRequest.requestId, prepared.reviewRequest.requestId);
  assert.deepEqual(retained.reviewRequest.context.targetedContext, []);
});

test("when supporting hunks exceed the changed-source byte limit, assessment remains blocked", async t => {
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
  assert.equal(renewed.reviewRequest.context.targetedContext.some(record => record.content), false);
  const result = await assess(fixture, renewed, { citations: [DOC] });
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /src\/retry\.js.*16000-byte|16000-byte.*src\/retry\.js/);
});

test("when support is dirty or falls outside a new commit tip, review cannot reuse it", async t => {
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

  // Act and assert: a dirty supporting path blocks the verdict.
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

  // Act and assert: the old assessment renews without reusing supporting hunks.
  const renewed = await assess(fixture, withSupport);
  assert.equal(renewed.status, "PENDING", renewed.evidence);
  assert.notEqual(renewed.reviewRequest.requestId, withSupport.reviewRequest.requestId);
  assert.equal(renewed.reviewRequest.scope.automatic.delivery.comparisonCommit, fixture.head);
  assert.deepEqual(renewed.reviewRequest.context.missingContextPaths, [SOURCE]);
  assert.equal(renewed.reviewRequest.context.targetedContext.some(record => record.content), false);

  const blocked = await assess(fixture, renewed, { citations: [DOC] });
  assert.equal(blocked.status, "BLOCKED");
  assert.match(blocked.evidence, /src\/retry\.js/);

  // Act and assert: the unavailable selector can still be removed.
  const withoutSupport = await review(fixture, renewed, { removeContextPaths: [SOURCE] });
  assert.equal(withoutSupport.status, "PENDING", withoutSupport.evidence);
  assert.deepEqual(withoutSupport.reviewRequest.context.missingContextPaths, []);
  assert.deepEqual(withoutSupport.reviewRequest.context.targetedContext, []);
});
