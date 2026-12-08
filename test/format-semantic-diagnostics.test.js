import assert from "node:assert/strict";
import test from "node:test";

import formatSemanticDiagnostics from "#root/omp-plugin/format-semantic-diagnostics.js";

test("when two historical checks pass the same revision, each identifies its requirement and final-review revisions", () => {
  // Arrange
  const settlement = {
    scope: {
      reviewScope: "final",
      headCommit: "2ddf7363aa0b6fa3fb79a70eed88d8640454cda7",
      baseCommit: "c2673e3684e1ae3a9a31f28f60fc6cba718291c2",
      comparisonCommit: "d61d8d290814f832d31dd6f70b59fde60e785470",
    },
  };
  const boundaries = {
    checkId: "marlens-rules:module-boundary-alignment",
    currentId: "98f7eb49-afb5-4d02-9803-492ccc054ecc",
    status: "PASS",
    settlement,
  };
  const readability = {
    checkId: "marlens-rules:scoped-readability",
    currentId: "484acf85-938c-45b4-98c1-642f3dcac6a1",
    status: "PASS",
    settlement,
  };

  // Act
  const boundaryReport = formatSemanticDiagnostics(boundaries);
  const readabilityReport = formatSemanticDiagnostics(readability);

  // Assert
  assert.match(boundaryReport, /^Module Boundary Alignment — PASS \(marlens-rules:module-boundary-alignment\)$/m);
  assert.match(readabilityReport, /^Scoped Readability — PASS \(marlens-rules:scoped-readability\)$/m);
  for (const report of [boundaryReport, readabilityReport]) {
    assert.match(report, /Retained verdict; freshness not checked/);
    assert.match(report, /Scope: cumulative final review/);
    assert.ok(report.includes(`Head: ${settlement.scope.headCommit}`));
    assert.ok(report.includes(`Base: ${settlement.scope.baseCommit}`));
    assert.ok(report.includes(`Comparison: ${settlement.scope.comparisonCommit}`));
  }
});

test("when a tip assessment fails, it reports the retained failure rather than a cumulative outcome", () => {
  // Arrange
  const diagnostics = {
    checkId: "marlens-rules:scoped-readability",
    currentId: "49175f3b-ebf1-41e6-a292-c2e283a7d6a5",
    status: "FAIL",
    settlement: {
      scope: {
        reviewScope: "commit",
        headCommit: "e6f451da47647eaf7fd27f53c45b93b07406fb50",
        baseCommit: "a1a3c756274b0d2768406d9a6b25089e5442088d",
        comparisonCommit: "d9120cf761b5ff18d53dbbb828539106a1048676",
      },
    },
  };

  // Act
  const report = formatSemanticDiagnostics(diagnostics);

  // Assert
  assert.equal(report, [
    "Scoped Readability — FAIL (marlens-rules:scoped-readability)",
    "  Retained verdict; freshness not checked",
    "  Scope: tip review",
    "  Head: e6f451da47647eaf7fd27f53c45b93b07406fb50",
    "  Base: a1a3c756274b0d2768406d9a6b25089e5442088d",
    "  Comparison: d9120cf761b5ff18d53dbbb828539106a1048676",
    "  Current request: 49175f3b-ebf1-41e6-a292-c2e283a7d6a5",
  ].join("\n"));
});

test("when a blocked assessment has no settlement scope, it still reports a retained verdict with unknown revisions", () => {
  // Arrange
  const diagnostics = {
    checkId: "marlens-rules:scoped-readability",
    currentId: "db44ea8a-e47a-4476-b4df-0f2a87eeef4a",
    status: "BLOCKED",
    settlement: {
      scope: null,
    },
  };

  // Act
  const report = formatSemanticDiagnostics(diagnostics);

  // Assert
  assert.equal(report, [
    "Scoped Readability — BLOCKED (marlens-rules:scoped-readability)",
    "  Retained verdict; freshness not checked",
    "  Scope: unknown",
    "  Head: unknown",
    "  Base: unknown",
    "  Comparison: unknown",
    "  Current request: db44ea8a-e47a-4476-b4df-0f2a87eeef4a",
  ].join("\n"));
});

test("when a successor is pending, its preparation details are not presented as reviewed revisions", () => {
  // Arrange
  const diagnostics = {
    checkId: "marlens-rules:scoped-readability",
    requestedId: "49175f3b-ebf1-41e6-a292-c2e283a7d6a5",
    currentId: "db44ea8a-e47a-4476-b4df-0f2a87eeef4a",
    superseded: true,
    status: "PENDING",
    pickup: "running",
    settlement: null,
    lineage: {
      current: {
        scope: {
          reviewScope: "final",
          headCommit: "2ddf7363aa0b6fa3fb79a70eed88d8640454cda7",
        },
      },
    },
  };

  // Act
  const report = formatSemanticDiagnostics(diagnostics);

  // Assert
  assert.equal(report, [
    "Scoped Readability — PENDING (marlens-rules:scoped-readability)",
    "  No retained verdict; freshness not checked",
    "  Pickup: assessor holds this request",
    "  Prepared scope: cumulative final review",
    "  Head: 2ddf7363aa0b6fa3fb79a70eed88d8640454cda7",
    "  Base: unknown",
    "  Comparison: unknown",
    "  Requested: 49175f3b-ebf1-41e6-a292-c2e283a7d6a5 (superseded)",
    "  Current successor: db44ea8a-e47a-4476-b4df-0f2a87eeef4a",
  ].join("\n"));
});
