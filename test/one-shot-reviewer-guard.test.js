import assert from "node:assert/strict";
import test from "node:test";

import registerOneShotReviewerGuard from "#root/omp-plugin/one-shot-reviewer-guard.js";

const primary = { provider: "example", id: "review" };

function reviewer(t) {
  const handlers = new Map();
  registerOneShotReviewerGuard({
    registerFlag() {},
    getFlag: () => "example/review",
    on: (event, handler) => handlers.set(event, handler),
  });
  const exit = t.mock.method(process, "exit", () => {});
  return {
    exit,
    request(model) {
      handlers.get("before_provider_request")({}, { model });
    },
    switchTo(model, announcement) {
      handlers.get("retry_fallback_applied")(announcement, { model });
    },
  };
}

test("when OMP walks a chain, only the primary and announced models can serve requests", (t) => {
  // Arrange
  const guard = reviewer(t);
  const alternate = { provider: "example", id: "backup" };
  const routed = { provider: "router", id: "organization/model" };
  const local = { provider: "local", id: "qwen3.5:4b" };

  // Act
  guard.request(primary);
  guard.switchTo(alternate, { role: "example/*", to: "example/backup:medium" });
  guard.request(alternate);
  guard.switchTo(routed, { role: "example/*", to: "router/organization/model@route:high" });
  guard.request(routed);
  guard.switchTo(local, { role: "router/*", to: "local/qwen3.5:4b" });
  guard.request(local);
  guard.request(primary);

  // Assert
  assert.equal(guard.exit.mock.callCount(), 0);
  guard.request({ provider: "local", id: "qwen3.5" });
  guard.request({ provider: "example", id: "back" });
  guard.request({ provider: "other", id: "backup" });
  assert.deepEqual(
    guard.exit.mock.calls.map((call) => call.arguments),
    [[78], [78], [78]],
  );
});

test("when a provider degrades without a configured chain, the guard vetoes the replacement", (t) => {
  // Arrange
  const guard = reviewer(t);
  const model = { provider: "fireworks", id: "standard" };

  // Act
  guard.switchTo(model, { role: "fireworks-fast", to: "fireworks/standard" });
  guard.request(model);

  // Assert
  assert.deepEqual(guard.exit.mock.calls[0].arguments, [78]);
});
