import assert from "node:assert/strict";
import test from "node:test";

import {
  formatAgentBatchReport,
  formatAgentRunReport,
  formatOnDemandReport,
  formatVerificationResults,
} from "#root/omp-plugin/reporters.js";

test("when a Quality run has a finding and a pending review, the card expands without private review inputs", () => {
  // Arrange
  const scope = { changedPaths: ["src/item.js"], repositoryRoot: "/private/checkout" };
  const results = [
    {
      id: "publisher:review",
      status: "FAIL",
      summary: "Incorrect total",
      scope,
      findings: [{ path: "src/item.js", line: 12, summary: "The last item is omitted" }],
      nextCheck: "Check the loop boundary",
    },
    {
      id: "publisher:other",
      status: "PENDING",
      summary: "Waiting for review",
      scope,
      standard: { source: "/private/standard", gold: "private rubric" },
      reviewRequest: { path: "/private/request.json", context: { changedCode: "private source" } },
    },
  ];

  // Act
  const { preview, expanded } = formatAgentRunReport(results, { tier: "quality", labels: new Map(), durationMs: 120 });

  // Assert
  assert.match(preview.text, /^Verifier · Agent checks · Quality\nFile +src\/item\.js[\s\S]*1 failed.*1 pending/);
  assert.doesNotMatch(preview.text, /omitted|private/);
  assert.match(expanded.text, /^Verifier · Agent checks · Quality\nFile +src\/item\.js\n/);
  assert.match(expanded.text, /src\/item\.js:12.*last item is omitted[\s\S]*Check the loop boundary/);
  assert.doesNotMatch(expanded.text, /private|Reviewer action/);
});

test("when an agent checks two historical revisions, the batch numbers targets and keeps both revision diagnostics", () => {
  // Arrange
  const options = { tier: "quality", labels: new Map(), durationMs: 20 };
  const firstRevision = "1".repeat(40);
  const secondRevision = "2".repeat(40);
  const first = formatAgentRunReport(
    [{ id: "publisher:first", status: "BLOCKED", summary: "First provider was unavailable" }],
    { ...options, selectedTarget: { commit: firstRevision } },
  );
  const second = formatAgentRunReport(
    [{ id: "publisher:second", status: "BLOCKED", summary: "Second provider was unavailable" }],
    { ...options, selectedTarget: { commit: secondRevision } },
  );

  // Act
  const { preview, expanded } = formatAgentBatchReport([first, second]);

  // Assert
  assert.equal(preview.text, "Verifier · Agent checks · Quality\n2 targets\n2 check scopes need attention");
  assert.ok(expanded.text.startsWith(preview.text));
  const sections = expanded.text.split("\n\nVerifier · Agent checks · Quality\n");
  assert.equal(sections.length, 3);
  assert.match(sections[1], /^Commit +111111111111[\s\S]*First provider was unavailable/);
  assert.doesNotMatch(sections[1], /Second provider/);
  assert.match(sections[2], /^Commit +222222222222[\s\S]*Second provider was unavailable/);
  assert.doesNotMatch(sections[2], /First provider/);
});

test("when different tiers check one revision, the batch names the revision and keeps tiers on individual checks", () => {
  // Arrange
  const commit = "3".repeat(40);
  const options = { labels: new Map(), durationMs: 20 };
  const first = formatAgentRunReport(
    [{ id: "publisher:first", status: "BLOCKED", summary: "First provider was unavailable" }],
    { ...options, tier: "budget", selectedTarget: { commit } },
  );
  const second = formatAgentRunReport(
    [{ id: "publisher:second", status: "BLOCKED", summary: "Second provider was unavailable" }],
    { ...options, tier: "quality", selectedTarget: { commit } },
  );

  // Act
  const { preview, expanded } = formatAgentBatchReport([first, second]);

  // Assert
  assert.equal(preview.text, "Verifier · Agent checks\nCommit   333333333333\n2 check scopes need attention");
  assert.ok(expanded.text.startsWith(preview.text));
  assert.match(expanded.text, /Agent checks · Budget\nCommit +333333333333/);
  assert.match(expanded.text, /Agent checks · Quality\nCommit +333333333333/);
});

test("when a model review passes, its explanation appears once alongside the evidence", () => {
  // Arrange
  const result = {
    id: "publisher:review",
    status: "PASS",
    summary: "The total includes the last item.",
    evidence: "The loop visits every index.",
    evaluation: { mode: "agentic" },
  };
  const options = { tier: "quality", labels: new Map(), durationMs: 120 };

  // Act
  const { expanded } = formatAgentRunReport([result], options);

  // Assert
  assert.deepEqual(expanded.text.match(/The total includes the last item\./g), [result.summary]);
  assert.ok(expanded.text.includes(`PASS publisher:review\n  ${result.summary}\n  Evidence: ${result.evidence}`));
});

test("when a foreground review passes, check details retain the explanation once", () => {
  // Arrange
  const result = {
    id: "publisher:review",
    status: "PASS",
    summary: "The total includes the last item.",
    evaluation: { mode: "agentic" },
  };

  // Act
  const { text } = formatOnDemandReport([result], { labels: new Map(), durationMs: 20 });

  // Assert
  assert.ok(text.includes(`Check details\n\nPASS publisher:review\n  ${result.summary}`));
  assert.deepEqual(text.match(/The total includes the last item\./g), [result.summary]);
});

test("when a lint binding blocks a Bash run, the panel gives one explanation and remedy", () => {
  // Arrange
  const result = {
    id: "verifier:project-lint",
    status: "BLOCKED",
    summary: "Lint execution for one package",
    lintVerdicts:
      "BLOCKED — lint did not complete · javascript (api)\nReason: No command ran\nNext: Bind direct eslint.",
    evidence: "Unsupported wrapper: bin/dev",
    nextCheck: "Bind direct eslint.",
  };
  const options = { tier: "quality", labels: new Map(), durationMs: 10 };

  // Act
  const { expanded } = formatAgentRunReport([result], options);

  // Assert
  assert.deepEqual(expanded.text.match(/Reason: No command ran/g), ["Reason: No command ran"]);
  assert.deepEqual(expanded.text.match(/BLOCKED/g), ["BLOCKED"]);
  assert.deepEqual(expanded.text.match(/Bind direct eslint/g), ["Bind direct eslint"]);
  assert.deepEqual(expanded.text.match(/verifier:project-lint/g), ["verifier:project-lint"]);
});

test("when a directory run mixes file results, groups passes and identifies failures by file", () => {
  // Arrange
  const results = [
    {
      id: "publisher:alignment",
      status: "PASS",
      summary: "First passing file",
      collection: { unit: "file", paths: ["test/first.js"] },
    },
    {
      id: "publisher:alignment",
      status: "PASS",
      summary: "Second passing file",
      collection: { unit: "file", paths: ["test/second.js"] },
    },
    {
      id: "publisher:alignment",
      status: "FAIL",
      summary: "Missing ordered comments",
      evidence: "test/third.js:17: Assert occurs before Act",
      collection: { unit: "file", paths: ["test/third.js"] },
    },
    {
      id: "publisher:format",
      status: "BLOCKED",
      summary: "Formatter not installed",
      nextCheck: "Restore project dependencies.",
      collection: { unit: "file", paths: ["test/third.js"] },
    },
  ];

  // Act
  const { text, styles } = formatOnDemandReport(results, {
    tier: "balanced",
    labels: new Map([["publisher:alignment", "Test alignment"]]),
    durationMs: 1240,
    collection: { target: "test", tracked: 4 },
  });

  // Assert
  assert.match(
    text,
    /^Verifier · Manual run · Balanced\nTarget +test\nTest alignment \(publisher:alignment\) · 1 failed · 2 passed\n/,
  );
  assert.match(
    text,
    /FAIL publisher:alignment · test\/third\.js\n {2}Missing ordered comments\n {2}Evidence: test\/third\.js:17: Assert occurs before Act/,
  );
  assert.match(
    text,
    /BLOCKED publisher:format · test\/third\.js\n {2}Formatter not installed\n {2}Next check: Restore project dependencies\./,
  );
  assert.match(text, /Coverage {2}3 of 4 tracked files in file-scoped checks/);
  assert.match(text, /Duration {2}1\.24 s$/);
  assert.doesNotMatch(text, /First passing file|Second passing file/);
  assert.ok(styles.some(({ start, end, color }) => color === "success" && text.slice(start, end) === "2 passed"));
});

test("when a failure-only repository report includes pending reviews, keeps exact resume handles without listing passes", () => {
  // Arrange
  const results = [
    {
      id: "publisher:format",
      status: "PASS",
      summary: "Formatted",
      collection: { unit: "file", paths: ["src/file.js"] },
    },
    {
      id: "publisher:boundary",
      status: "PENDING",
      summary: "Review prepared",
      reviewRequest: { path: "/tmp/retained-review.json" },
      collection: { unit: "file", paths: ["src/file.js"] },
    },
  ];

  // Act
  const { text } = formatOnDemandReport(results, {
    labels: new Map(),
    durationMs: 17,
    failuresOnly: true,
    collection: { target: "Repository", tracked: 2 },
  });

  // Assert
  assert.doesNotMatch(text, /publisher:format|Formatted|passed/);
  assert.match(text, /PENDING publisher:boundary · src\/file\.js/);
  assert.match(text, /review '\/tmp\/retained-review\.json' --resume --reporter text/);
  assert.match(text, /Coverage {2}1 of 2 tracked files in file-scoped checks/);
});

test("when checks fail or cannot run, text keeps their evidence and next check distinct", () => {
  // Arrange
  const results = [
    {
      id: "publisher:alignment",
      status: "FAIL",
      summary: "1 test-alignment violation found.",
      evidence: "tests/downloads.test.ts:169: missing ordered comments\nExpected Arrange, Act, Assert.",
      nextCheck: "Add ordered comments.\nRerun the check.",
      matches: [{ path: "tests/downloads.test.ts", trigger: "**/*.test.ts" }],
    },
    {
      id: "publisher:database",
      status: "BLOCKED",
      summary: "Database is unavailable.",
    },
  ];

  // Act
  const output = formatVerificationResults(results);

  // Assert
  assert.equal(
    output,
    `FAIL publisher:alignment
  1 test-alignment violation found.
  Evidence: tests/downloads.test.ts:169: missing ordered comments
  Expected Arrange, Act, Assert.
  Next check: Add ordered comments.
  Rerun the check.

BLOCKED publisher:database
  Database is unavailable.`,
  );
});

test("when manual results pass or are suppressed, text does not mislabel them as failures", () => {
  // Arrange
  const results = [
    { id: "publisher:pass", status: "PASS", summary: "Gold met." },
    {
      id: "publisher:legacy",
      status: "SUPPRESSED",
      summary: "Automatic verification suppressed",
      evidence: "legacy/test.ts matched legacy/**: vendor-owned fixture",
    },
  ];

  // Act
  const output = formatVerificationResults(results);

  // Assert
  assert.equal(
    output,
    `PASS publisher:pass
  Gold met.

SUPPRESSED publisher:legacy
  Automatic verification suppressed
  Evidence: legacy/test.ts matched legacy/**: vendor-owned fixture`,
  );
});

test("when semantic verification fails, text identifies its governing standard and failed quality standard", () => {
  // Arrange
  const results = [
    {
      id: "publisher:module-boundary",
      status: "FAIL",
      summary: "The extracted accessor owns no independent boundary.",
      standard: {
        id: "publisher:module-boundary",
        source: "publisher/docs/organization.md#module-boundaries",
        gold: "An extraction owns a meaningful invariant or independently changing behavior.",
      },
      evidence: "src/account-name.js:2: return account.name;",
      nextCheck: "Inline the field selection and evaluate the corrected scope.",
    },
  ];

  // Act
  const output = formatVerificationResults(results);

  // Assert
  assert.equal(
    output,
    `FAIL publisher:module-boundary
  The extracted accessor owns no independent boundary.
  Standard: publisher/docs/organization.md#module-boundaries
  Quality standard: An extraction owns a meaningful invariant or independently changing behavior.
  Evidence: src/account-name.js:2: return account.name;
  Next check: Inline the field selection and evaluate the corrected scope.`,
  );
});

test("when the launcher supports exact request IDs, pending text offers a UUID resume command", (t) => {
  // Arrange
  const previousCapability = process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT;
  t.after(() => {
    if (previousCapability === undefined) delete process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT;
    else process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT = previousCapability;
  });
  process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT = "1";
  const result = {
    id: "publisher:alignment",
    status: "PENDING",
    summary: "Semantic evaluation is ready for assessment",
    reviewRequest: {
      requestId: "21883d11-72b1-4adc-98f0-ea1393b16c59",
      path: "/tmp/cache/8a3b6ed1-e1ef-417d-a0f4-398192821271.other-request.json",
    },
  };

  // Act
  const output = formatVerificationResults([result]);

  // Assert
  assert.ok(output.includes("  Review request: 21883d11-72b1-4adc-98f0-ea1393b16c59\n"));
  assert.ok(output.endsWith(" review '21883d11-72b1-4adc-98f0-ea1393b16c59' --resume --reporter text"));
  assert.doesNotMatch(output, /\/tmp\/cache\//);
});

test("when a pending result lacks a valid request ID, text retains its exact path even with launcher support", (t) => {
  // Arrange
  const previousCapability = process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT;
  t.after(() => {
    if (previousCapability === undefined) delete process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT;
    else process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT = previousCapability;
  });
  process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT = "1";
  const result = {
    id: "publisher:alignment",
    status: "PENDING",
    summary: "Semantic evaluation is ready for assessment",
    reviewRequest: {
      requestId: "21883d11-72b1-4adc-98f0-ea1393b16c59\n",
      path: "/tmp/cache/21883d11-72b1-4adc-98f0-ea1393b16c59.json",
    },
  };

  // Act
  const output = formatVerificationResults([result]);

  // Assert
  assert.ok(output.includes("  Review request: /tmp/cache/21883d11-72b1-4adc-98f0-ea1393b16c59.json\n"));
  assert.ok(output.endsWith(" review '/tmp/cache/21883d11-72b1-4adc-98f0-ea1393b16c59.json' --resume --reporter text"));
});
