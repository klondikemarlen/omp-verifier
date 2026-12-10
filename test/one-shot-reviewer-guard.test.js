import assert from "node:assert/strict";
import test from "node:test";

import registerOneShotReviewerGuard from "#root/omp-plugin/one-shot-reviewer-guard.js";

const EXACT = "example-provider/review-model.v2";

function fakePi(exact = EXACT) {
  const handlers = new Map();
  const flags = { "verifier-exact-model": exact };
  return {
    handlers,
    registerFlag(name) {
      if (!(name in flags)) flags[name] = undefined;
    },
    getFlag(name) {
      return flags[name];
    },
    setActiveTools: async () => {},
    on(event, handler) {
      handlers.set(event, handler);
    },
  };
}

function arrangeGuard(t, exact = EXACT) {
  const pi = fakePi(exact);
  registerOneShotReviewerGuard(pi);
  const beforeProviderRequest = pi.handlers.get("before_provider_request");
  const fallbackApplied = pi.handlers.get("retry_fallback_applied");
  assert.ok(beforeProviderRequest, "guard registers a provider-request veto");
  assert.ok(fallbackApplied, "guard listens for host fallback announcements");

  const originalExit = process.exit;
  let exitCode;
  process.exit = code => {
    exitCode = code;
    throw new Error(`process.exit(${code})`);
  };
  t.after(() => {
    process.exit = originalExit;
  });

  const request = model => {
    exitCode = undefined;
    try {
      beforeProviderRequest({ type: "before_provider_request" }, { model });
    } catch (error) {
      assert.equal(error.message, "process.exit(78)");
    }
    return exitCode;
  };

  return { pi, fallbackApplied, request };
}

test("the reviewer guard admits the exact selected provider/model", t => {
  // Arrange
  const { request } = arrangeGuard(t);

  // Act and assert
  assert.equal(request({ provider: "example-provider", id: "review-model.v2" }), undefined);
});

test("the reviewer guard vetoes a model the host never announced", t => {
  // Arrange
  const { request } = arrangeGuard(t);

  // Act and assert
  assert.equal(request({ provider: "devin", id: "swe-2-1" }), 78);
  assert.equal(request(undefined), 78);
});

test("the reviewer guard admits a fallback the host announced with an effort suffix", t => {
  // Arrange
  const { fallbackApplied, request } = arrangeGuard(t);
  fallbackApplied({ type: "retry_fallback_applied", from: EXACT, to: "devin/swe-2-1:medium", role: "openai-codex/*" });

  // Act and assert
  assert.equal(request({ provider: "devin", id: "swe-2-1" }), undefined);
});

test("the reviewer guard admits chained fallbacks announced later", t => {
  // Arrange
  const { fallbackApplied, request } = arrangeGuard(t);
  fallbackApplied({ type: "retry_fallback_applied", from: EXACT, to: "devin/swe-2-1:medium", role: "openai-codex/*" });
  fallbackApplied({ type: "retry_fallback_applied", from: "devin/swe-2-1:medium", to: "local/qwen3-1.7b", role: "devin/*" });

  // Act and assert
  assert.equal(request({ provider: "local", id: "qwen3-1.7b" }), undefined);
});

test("the reviewer guard admits a routed fallback selector", t => {
  // Arrange
  const { fallbackApplied, request } = arrangeGuard(t);
  fallbackApplied({ type: "retry_fallback_applied", from: EXACT, to: "openrouter/google/gemini-x@google:high", role: "example-provider/*" });

  // Act and assert
  assert.equal(request({ provider: "openrouter", id: "google/gemini-x" }), undefined);
});

test("the reviewer guard rejects ids that only prefix-match an announced fallback", t => {
  // Arrange
  const { fallbackApplied, request } = arrangeGuard(t);
  fallbackApplied({ type: "retry_fallback_applied", from: EXACT, to: "openai/gpt-4o:high", role: "example-provider/*" });

  // Act and assert
  assert.equal(request({ provider: "openai", id: "gpt-4" }), 78);
  assert.equal(request({ provider: "openai", id: "gpt-4o" }), undefined);
});

test("the reviewer guard ignores fallback announcements without a selector", t => {
  // Arrange
  const { fallbackApplied, request } = arrangeGuard(t);
  fallbackApplied({ type: "retry_fallback_applied", from: EXACT, role: "example-provider/*" });

  // Act and assert
  assert.equal(request({ provider: "devin", id: "swe-2-1" }), 78);
});
