import assert from "node:assert/strict";
import test from "node:test";

import { projectRenewedReview, retainedReviewEvidence } from "#root/omp-plugin/semantic-review-delta.js";

test("when a renewal recaptures equal evidence, only evidence sections can be retained", () => {
  // Arrange
  const previousPayload = {
    requestId: "original-request",
    path: "/tmp/original-request.json",
    version: 1,
    nonce: "shared-nonce",
    check: {
      id: "documentation-review",
    },
    scope: {
      changedPaths: ["README.md"],
    },
    missingContext: [],
    continuation: {
      phase: "batch",
    },
    standard: {
      rubric: ["Verify claims against source"],
    },
    priorAssessment: {
      requestId: "earlier-assessment",
    },
    context: {
      fingerprint: "equal-fingerprint",
      changedCode: ["README.md"],
      projectGuidance: ["AGENTS.md"],
    },
  };
  const nextPayload = structuredClone(previousPayload);
  nextPayload.requestId = "renewed-request";

  // Act
  const retainedEvidence = retainedReviewEvidence(previousPayload, nextPayload);

  // Assert
  assert.deepStrictEqual(retainedEvidence, {
    requestId: "original-request",
    unchanged: ["standard", "priorAssessment"],
    unchangedContext: ["changedCode", "projectGuidance"],
    removed: [],
    removedContext: [],
  });
});

test("when a renewal invalidates earlier evidence, the packet delivers replacements and names removals", () => {
  // Arrange
  const previousPayload = {
    requestId: "original-request",
    standard: {
      rubric: ["Check the example"],
    },
    priorAssessment: {
      requestId: "earlier-assessment",
    },
    context: {
      fingerprint: "previous-fingerprint",
      changedCode: ["README.md"],
      targetedContext: ["old-example.js", "current-example.js"],
      externalContext: ["external-example.js"],
    },
  };
  const context = Object.freeze({
    fingerprint: "current-fingerprint",
    changedCode: ["README.md"],
    targetedContext: ["current-example.js"],
    callers: ["consumer.js"],
  });
  const nextPayload = Object.freeze({
    requestId: "renewed-request",
    path: "/tmp/renewed-request.json",
    check: {
      id: "documentation-review",
    },
    scope: {
      contextPaths: ["current-example.js"],
    },
    missingContext: ["Required source is absent"],
    continuation: {
      phase: "batch",
    },
    standard: {
      rubric: ["Check the example and its callers"],
    },
    context,
  });
  const result = Object.freeze({
    id: "documentation-review",
    status: "PENDING",
    reviewRequest: nextPayload,
  });

  // Act
  const retainedEvidence = retainedReviewEvidence(previousPayload, nextPayload);
  const projected = projectRenewedReview(result, retainedEvidence);

  // Assert
  assert.deepStrictEqual(projected, {
    id: "documentation-review",
    status: "PENDING",
    reviewRequest: {
      requestId: "renewed-request",
      path: "/tmp/renewed-request.json",
      check: {
        id: "documentation-review",
      },
      scope: {
        contextPaths: ["current-example.js"],
      },
      missingContext: ["Required source is absent"],
      continuation: {
        phase: "batch",
      },
      standard: {
        rubric: ["Check the example and its callers"],
      },
      context: {
        fingerprint: "current-fingerprint",
        targetedContext: ["current-example.js"],
        callers: ["consumer.js"],
      },
      retainedEvidence: {
        requestId: "original-request",
        unchanged: [],
        unchangedContext: ["changedCode"],
        removed: ["priorAssessment"],
        removedContext: ["externalContext"],
      },
    },
  });
});

test("when only the standard is retained, the packet omits it without copying the current context", () => {
  // Arrange
  const previousPayload = {
    requestId: "original-request",
    standard: {
      rubric: ["Check the example"],
    },
    context: {
      fingerprint: "previous-fingerprint",
      targetedContext: ["previous-example.js"],
    },
  };
  const nextPayload = {
    requestId: "renewed-request",
    standard: {
      rubric: ["Check the example"],
    },
    context: {
      fingerprint: "current-fingerprint",
      targetedContext: ["current-example.js"],
    },
  };
  const result = {
    reviewRequest: nextPayload,
  };

  // Act
  const retainedEvidence = retainedReviewEvidence(previousPayload, nextPayload);
  const projected = projectRenewedReview(result, retainedEvidence);

  // Assert
  assert.strictEqual(projected.reviewRequest.context, nextPayload.context);
  assert.strictEqual(Object.hasOwn(projected.reviewRequest, "standard"), false);
});

test("when no previous evidence is retained, projection leaves the full packet untouched", () => {
  // Arrange
  const result = {
    reviewRequest: {
      requestId: "current-request",
      context: {
        changedCode: ["README.md"],
      },
    },
  };

  // Act
  const projected = projectRenewedReview(result, undefined);

  // Assert
  assert.strictEqual(projected, result);
});

test("when a previous section is only inherited by the renewal, it is removed from delivered evidence", () => {
  // Arrange
  const previousPayload = {
    requestId: "original-request",
    context: {
      fingerprint: "previous-fingerprint",
      externalContext: ["external-example.js"],
    },
  };
  const nextContext = Object.create({
    externalContext: ["external-example.js"],
  });
  nextContext.fingerprint = "current-fingerprint";
  const nextPayload = {
    requestId: "renewed-request",
    context: nextContext,
  };

  // Act
  const retainedEvidence = retainedReviewEvidence(previousPayload, nextPayload);

  // Assert
  assert.deepStrictEqual(retainedEvidence, {
    requestId: "original-request",
    unchanged: [],
    unchangedContext: [],
    removed: [],
    removedContext: ["externalContext"],
  });
});
