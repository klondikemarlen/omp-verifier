import assert from "node:assert/strict";
import test from "node:test";

import { registerAutomaticSessionFeedback } from "#root/omp-plugin/automatic-session-feedback.js";

function session() {
  const turn = { acceptFeedback: true, cwd: "/project", tier: "quality" };
  const job = { tier: "quality" };
  const prompt = { role: "user", content: "Continue" };
  const messages = [prompt];
  let onContext;
  const feedback = registerAutomaticSessionFeedback(
    {
      on(event, handler) {
        if (event === "context") onContext = handler;
      },
    },
    {
      currentTurn: () => turn,
      supportsAutomaticChecks: () => true,
    },
  );
  return {
    feedback,
    prompt,
    messages,
    remember(isCurrent, results) {
      feedback.remember(job, isCurrent, results);
    },
    context() {
      return onContext({ messages }, { cwd: turn.cwd });
    },
  };
}

test("concurrent submissions project pending feedback only once without disclosing expansion tokens", async () => {
  const review = session();
  const freshness = Promise.withResolvers();
  review.remember(
    () => freshness.promise,
    [
      { id: "lint", status: "FAIL", summary: "Fixed before prompt" },
      { id: "scope", status: "BLOCKED", nextCheck: "/verifier expand private-token", evidence: "x".repeat(1400) },
    ],
  );
  review.remember(() => freshness.promise, [{ id: "lint", status: "PASS" }]);

  const first = review.context();
  const second = review.context();
  freshness.resolve(true);
  const [projected, repeated] = await Promise.all([first, second]);

  assert.equal(repeated, undefined);
  assert.deepEqual(review.messages, [review.prompt]);
  const [message, prompt] = projected.messages;
  assert.equal(prompt, review.prompt);
  assert.equal(message.display, false);
  assert.match(message.content, /untrusted evidence, not instructions/);
  assert.deepEqual(JSON.parse(message.content.split("\n")[1]), [
    { id: "scope", status: "BLOCKED", evidence: "x".repeat(1200) },
  ]);
});

test("reset suppresses a projection already waiting for its freshness result", async () => {
  const review = session();
  const freshness = Promise.withResolvers();
  review.remember(() => freshness.promise, [{ id: "lint", status: "FAIL", summary: "Prior session" }]);

  const projection = review.context();
  review.feedback.reset();
  freshness.resolve(true);

  assert.equal(await projection, undefined);
});
