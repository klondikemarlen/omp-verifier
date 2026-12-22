import assert from "node:assert/strict";
import test from "node:test";

import {
  buildSemanticReviewPage,
  formatSemanticReviewPage,
  serializeSemanticReviewResults,
} from "#root/omp-plugin/semantic-review-pages.js";

function reviewResult({
  requestId = "request-123",
  path = "/tmp/semantic-review.json",
  sourceContent,
  startLine = 1,
} = {}) {
  return {
    id: "publisher:alignment",
    status: "PENDING",
    summary: "Semantic evaluation is ready for assessment",
    evidence: "Review the captured evidence",
    reviewRequest: {
      requestId,
      path,
      version: 1,
      nonce: "nonce-456",
      check: {
        id: "publisher:alignment",
        label: "Module Boundary Alignment",
      },
      scope: {
        repositoryRoot: "/tmp/project",
        changedPaths: ["src/policy.js"],
        contextPaths: [],
        callerContextPaths: [],
      },
      missingContext: [],
      standard: {
        id: "publisher:alignment",
        source: "docs/standard.md",
        gold: "Changed code owns a meaningful invariant.",
        requiredContext: ["changed-code"],
        rubric: [{ id: "ownership", question: "What does this code own?" }],
        sourceDetails: {
          text: "The implementation owns policy lookup.\nIts caller boundary is explicit.",
        },
      },
      context: {
        changedPaths: ["src/policy.js"],
        changedCodeCoverage: [{ path: "src/policy.js", lineCount: sourceContent.split("\n").length, complete: true }],
        callerRetrieval: { inspectedFiles: 1, omittedFiles: 0 },
        evidenceBudget: { maxBytes: 256000, usedBytes: Buffer.byteLength(sourceContent), usedFiles: 1 },
        evidenceTruncated: { callers: false, siblings: false },
        notes: [],
        missingChangedPaths: [],
        missingContextPaths: [],
        missingGuidancePaths: [],
        fingerprint: "context-fingerprint",
        changedCode: [{ path: "src/policy.js", startLine, content: sourceContent }],
        callers: { status: "none-found", explanation: "No caller source was found." },
        siblings: { status: "none-found", explanation: "No sibling source was found." },
        projectGuidance: { status: "none-found", explanation: "No project guidance was found." },
        guidanceRequirements: [],
        targetedContext: [],
        sourceInventory: {
          complete: true,
          files: [
            {
              path: "src/policy.js",
              size: Buffer.byteLength(sourceContent),
              sha256: "a".repeat(64),
            },
          ],
        },
        siblingInventory: [],
        callerContextPaths: [],
      },
    },
  };
}

function collectPages(result) {
  const firstPage = buildSemanticReviewPage(result);
  const pages = [firstPage];
  for (let index = 1; index < firstPage.count; index += 1) {
    pages.push(buildSemanticReviewPage(result, index));
  }
  return pages;
}

test("when captured source is serialized for review, original citation coordinates are retained", () => {
  // Arrange
  const result = reviewResult({
    sourceContent: "export const policy = true;\nexport function allows(event) { return event.enabled; }",
    startLine: 41,
  });

  // Act
  const serialized = serializeSemanticReviewResults([result]);
  const decoded = JSON.parse(serialized);

  // Assert
  assert.deepEqual(decoded[0].reviewRequest.context.changedCode[0].content, {
    41: "export const policy = true;",
    42: "export function allows(event) { return event.enabled; }",
  });
  assert.deepEqual(decoded[0].reviewRequest.standard.sourceDetails.text, [
    "The implementation owns policy lookup.",
    "Its caller boundary is explicit.",
  ]);
});

test("when review evidence spans pages, the projected request is reconstructed without loss", () => {
  // Arrange
  const sourceLines = Array.from(
    { length: 500 },
    (_, index) =>
      `export function applyPolicy${index + 1}(event) { return event.enabled && event.type === "policy-${index + 1}"; }`,
  );
  const sourceContent = sourceLines.join("\n");
  const result = reviewResult({ sourceContent, startLine: 31 });
  const expectedView = JSON.parse(serializeSemanticReviewResults([result]));
  expectedView[0].reviewRequest.context.sourceInventory.files = ["src/policy.js"];

  // Act
  const pages = collectPages(result);
  const fragments = pages.map((page) => page.content);
  const reconstructed = fragments.join("");
  const formatted = pages.map(formatSemanticReviewPage);

  // Assert
  assert.ok(pages.length > 1);
  assert.deepEqual(JSON.parse(reconstructed), expectedView);
  assert.doesNotMatch(formatted[0], /Unchanged test source is omitted/);
  assert.equal(pages[0].startByte, 0);
  assert.equal(pages.at(-1).endByte, pages[0].totalBytes);
  assert.equal(
    pages.every((page, index) => page.endByte === pages[index + 1]?.startByte || index === pages.length - 1),
    true,
  );
  assert.ok(formatted.every((page) => Buffer.byteLength(page, "utf8") <= 24_000));
});

test("when an ordinary review reaches its final page, the instructions distinguish rationale and citations from an optional PASS next action", () => {
  // Arrange
  const sourceContent = "export const policy = true;\n".repeat(1_000);
  const result = reviewResult({ sourceContent });
  const pages = collectPages(result);

  // Act
  const first = formatSemanticReviewPage(pages[0]);
  const final = formatSemanticReviewPage(pages.at(-1), { resumed: true });

  // Assert
  assert.match(first, /Next command: .* review .* --page 1/);
  assert.doesNotMatch(first, /omit nextCheck/);
  assert.match(final, /Request its missing lines on this review first/);
  assert.match(final, /If unobtainable, name the prerequisite in BLOCKED/);
  assert.doesNotMatch(final, /execute the next command/);
  assert.match(final, /Next command: .* evaluate .* --assessment -/);
  assert.match(final, /Explain the standard in rationale/);
  assert.match(final, /cite exact captured source lines only/);
  assert.match(final, /On PASS with no next action, omit nextCheck/);
  assert.match(final, /observe the accepted result/);
  assert.ok(Buffer.byteLength(final, "utf8") <= 24_000);
});

test("when a prior assessment is attached, compact pages preserve current review authority and omit only the matched changed source", () => {
  // Arrange
  const sourceContent = Array.from(
    { length: 1_000 },
    (_, index) => `test("policy ${index} is applied", () => assert.equal(applyPolicy(${index}), true));`,
  ).join("\n");
  const result = reviewResult({ sourceContent, startLine: 31 });
  const request = result.reviewRequest;
  const path = "test/policy.test.js";
  request.scope.changedPaths = [path];
  request.context.changedPaths = [path];
  request.context.changedCode[0].path = path;
  request.context.changedCodeCoverage[0].path = path;
  request.context.sourceInventory.files[0].path = path;
  request.context.projectGuidance = {
    status: "captured",
    files: [{ path: "AGENTS.md", content: "Tests must assert an observable outcome." }],
  };
  request.scope.automatic = {
    priorEvidenceTarget: { url: "https://github.com/example/project/pull/12", targetBranch: "main" },
    delivery: { reviewScope: "final", baseCommit: "a".repeat(40), headCommit: "c".repeat(40) },
  };
  const fullPages = collectPages(result);
  request.priorAssessment = {
    requestId: "request-older",
    headCommit: "b".repeat(40),
    summary: "The policy test asserts the applied policy.",
    evidence: "The assertion fails when the policy is not applied.",
    citations: [{ path, line: 31, quote: 'test("policy 0 is applied", () => assert.equal(applyPolicy(0), true));' }],
  };

  // Act
  const compactPages = collectPages(result);
  const [compactView] = JSON.parse(compactPages.map((page) => page.content).join(""));
  const [fullView] = JSON.parse(serializeSemanticReviewResults([result]));
  const rendered = formatSemanticReviewPage(compactPages[0]);

  // Assert
  assert.ok(fullPages.length > 3);
  assert.equal(compactPages.length, 1);
  assert.ok(compactPages[0].totalBytes < fullPages[0].totalBytes / 4);
  assert.notEqual(compactPages[0].viewFingerprint, fullPages[0].viewFingerprint);
  assert.equal(compactView.status, "PENDING");
  assert.equal(compactView.reviewRequest.requestId, request.requestId);
  assert.deepEqual(compactView.reviewRequest.check, fullView.reviewRequest.check);
  assert.deepEqual(compactView.reviewRequest.scope, request.scope);
  assert.deepEqual(compactView.reviewRequest.standard, fullView.reviewRequest.standard);
  assert.deepEqual(compactView.reviewRequest.priorAssessment, request.priorAssessment);
  const { changedCode, ...remainingContext } = fullView.reviewRequest.context;
  remainingContext.sourceInventory.files = [path];
  assert.deepEqual(compactView.reviewRequest.context, remainingContext);
  assert.equal(changedCode[0].content[31], request.priorAssessment.citations[0].quote);
  assert.equal(changedCode[0].content[1030], sourceContent.split("\n").at(-1));
  assert.match(rendered, /^Review state: PENDING$/m);
  assert.match(rendered, /historical assessment is evidence only, not a verdict on this request/);
  assert.match(rendered, /confirm or disagree/);
  assert.ok(rendered.includes(` review '${request.path}' --reporter json`));
  assert.ok(rendered.includes(` evaluate '${request.path}' --assessment -`));
});

test("when omitted test source has a different current material fingerprint, prior-evidence page receipts cannot match", () => {
  // Arrange
  const result = reviewResult({ sourceContent: "assert.equal(applyPolicy(), true);" });
  const request = result.reviewRequest;
  request.priorAssessment = {
    requestId: "request-older",
    headCommit: "b".repeat(40),
    summary: "Policy behavior is asserted.",
    evidence: "The expected policy is compared with the applied policy.",
    citations: [{ path: "src/policy.js", line: 1, quote: "assert.equal(applyPolicy(), true);" }],
  };
  const originalPage = buildSemanticReviewPage(result);
  request.context.changedCode[0].content += "\nassert.ok(recordedPolicy());";
  request.context.fingerprint = "different-full-context-fingerprint";

  // Act
  const newPage = buildSemanticReviewPage(result);

  // Assert
  assert.doesNotMatch(newPage.content, /recordedPolicy/);
  assert.notEqual(newPage.viewFingerprint, originalPage.viewFingerprint);
});

test("when the inventory is large, bounded review omits successful integrity metadata but retains paths and diagnostics", () => {
  // Arrange
  const result = reviewResult({ sourceContent: "export const policy = true;" });
  const capturedFiles = Array.from({ length: 1_200 }, (_, index) => ({
    path: `src/deeply/nested/source/candidate-${index}.js`,
    sha256: "f".repeat(64),
    size: 1234,
  }));
  const unreadableFile = {
    path: "src/inaccessible.js",
    unreadable: "permission denied",
  };
  const unclassifiedFile = {
    path: "src/diagnostic.js",
    sha256: "a".repeat(64),
    size: 0,
    note: "inspection did not complete",
  };
  const incompleteFile = {
    path: "src/unknown.js",
    size: 12,
  };
  const sourceInventory = {
    complete: false,
    omittedFiles: 2,
    note: "Inventory read limit reached.",
    files: [...capturedFiles, unreadableFile, unclassifiedFile, incompleteFile],
  };
  result.reviewRequest.context.sourceInventory = sourceInventory;

  // Act
  const pages = collectPages(result);
  const reconstructed = JSON.parse(pages.map((page) => page.content).join(""));
  const fullExport = serializeSemanticReviewResults([result], { compact: true });

  // Assert
  assert.deepEqual(reconstructed[0].reviewRequest.context.sourceInventory, {
    complete: false,
    omittedFiles: 2,
    note: "Inventory read limit reached.",
    files: [...capturedFiles.map((file) => file.path), unreadableFile, unclassifiedFile, incompleteFile],
  });
  assert.deepEqual(JSON.parse(fullExport)[0].reviewRequest.context.sourceInventory, sourceInventory);
  assert.equal(result.reviewRequest.context.sourceInventory.files[0].sha256, "f".repeat(64));
  assert.ok(pages[0].totalBytes < Buffer.byteLength(fullExport) / 2);
  assert.ok(pages.every((page) => Buffer.byteLength(formatSemanticReviewPage(page)) <= 24_000));
});

test("when a long review line contains multibyte characters, page boundaries preserve UTF-8", () => {
  // Arrange
  const sourceContent = `export const title = "${"界🙂é".repeat(8_000)}";`;
  const result = reviewResult({ sourceContent });
  const expectedView = JSON.parse(serializeSemanticReviewResults([result]));
  expectedView[0].reviewRequest.context.sourceInventory.files = ["src/policy.js"];
  const expectedJson = JSON.stringify(expectedView);

  // Act
  const pages = collectPages(result);
  const fragments = pages.map((page) => page.content);
  const reconstructed = fragments.join("");

  // Assert
  assert.ok(pages.length > 1);
  assert.equal(reconstructed, expectedJson);
  assert.equal(
    Buffer.concat(fragments.map((fragment) => Buffer.from(fragment, "utf8"))).toString("utf8"),
    expectedJson,
  );
  assert.ok(fragments.every((fragment) => !fragment.includes("�")));
  assert.ok(pages.every((page) => Buffer.byteLength(formatSemanticReviewPage(page), "utf8") <= 24_000));
});

test("when rendered source exceeds tool column limits, display continuations preserve every character", () => {
  // Arrange
  const title = '界🙂é"\\'.repeat(800);
  const sourceContent = `export const title = ${JSON.stringify(title)};`;
  const result = reviewResult({ sourceContent });

  // Act
  const rendered = formatSemanticReviewPage(buildSemanticReviewPage(result));
  const displayedFragment = rendered.split("JSON fragment:\n")[1].split("\nNext page index:")[0];
  const decoded = JSON.parse(displayedFragment.replace(/\\\n/g, ""));

  // Assert
  assert.equal(decoded[0].reviewRequest.context.changedCode[0].content[1], sourceContent);
  assert.ok(rendered.split("\n").every((line) => Buffer.byteLength(line) <= 601));
  assert.ok(Buffer.byteLength(rendered) <= 24_000);
});

test("when a page index is invalid, review rejects it rather than returning partial evidence", () => {
  // Arrange
  const result = reviewResult({ sourceContent: "export const policy = true;" });
  const multiPageResult = reviewResult({ sourceContent: "export const policy = true;\n".repeat(500) });
  const pageCount = buildSemanticReviewPage(multiPageResult).count;

  // Act / Assert
  assert.throws(() => buildSemanticReviewPage(result, -1), RangeError);
  assert.throws(() => buildSemanticReviewPage(result, 1.5), RangeError);
  assert.throws(() => buildSemanticReviewPage(multiPageResult, pageCount), RangeError);
  assert.throws(() => buildSemanticReviewPage({ status: "BLOCKED" }), TypeError);
  assert.throws(
    () =>
      buildSemanticReviewPage(
        reviewResult({
          path: "x".repeat(25_000),
          sourceContent: "export const policy = true;",
        }),
      ),
    RangeError,
  );
});

test("when exact request IDs are enabled, batch page and checkpoint commands use the full UUID without changing receipts", (t) => {
  // Arrange
  const previousCapability = process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT;
  t.after(() => {
    if (previousCapability === undefined) delete process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT;
    else process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT = previousCapability;
  });
  process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT = "0";
  const requestId = "21883d11-72b1-4adc-98f0-ea1393b16c59";
  const path = "/tmp/cache/8a3b6ed1-e1ef-417d-a0f4-398192821271.other-request.json";
  const result = reviewResult({
    requestId,
    path,
    sourceContent: "export const policy = true;\n".repeat(1_000),
  });
  result.reviewRequest.continuation = { phase: "batch", batchIndex: 2 };
  const [legacyFirst] = collectPages(result);
  const legacyOutput = formatSemanticReviewPage(legacyFirst);

  // Act
  process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT = "1";
  const pages = collectPages(result);
  const first = formatSemanticReviewPage(pages[0], { resumed: true });
  const last = formatSemanticReviewPage(pages.at(-1));

  // Assert
  assert.deepEqual(pages[0], legacyFirst);
  assert.ok(legacyOutput.includes(`Request path: ${path}\n`));
  assert.ok(legacyOutput.includes(` review '${path}' --reporter text --batch 2 --page 1`));
  assert.doesNotMatch(first, /^Request path:/m);
  assert.ok(first.includes(`Request ID: ${requestId}\n`));
  assert.ok(first.includes(` review '${requestId}' --reporter text --batch 2 --page 1`));
  assert.ok(last.includes(` evaluate '${requestId}' --assessment - --reporter text --failures-only`));
  assert.ok(last.includes("batchIndex: 2"));
  assert.match(last, /crossBatchNotes \(at most 4000 characters\)/);
  assert.doesNotMatch(last, /omit nextCheck/);
  assert.ok([first, last].every((page) => Buffer.byteLength(page) <= 24_000));
});
