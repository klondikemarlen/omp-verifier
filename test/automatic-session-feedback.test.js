import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { registerAutomaticSessionFeedback } from "#root/omp-plugin/automatic-session-feedback.js";
import { captureVerificationFreshness } from "#root/omp-plugin/verification-freshness.js";
import { bindLint, projectFixture } from "#root/test/project-lint-fixture.js";

function session() {
  const turn = { isLive: () => true, cwd: "/project", tier: "quality" };
  const job = { tier: "quality" };
  const prompt = { role: "user", content: "Continue" };
  const messages = [prompt];
  let onContext;
  const feedback = registerAutomaticSessionFeedback(
    {
      on(event, handler) {
        if (event === "context") {
          onContext = handler;
        }
      },
    },
    () => true,
  );
  feedback.arm(turn);
  return {
    feedback,
    armNextTurn: () => feedback.arm({ ...turn }),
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

test("when a failure remains current, the next prompt receives its finding", async () => {
  // Arrange
  const review = session();
  review.remember(async () => true, [{ id: "lint", status: "FAIL", summary: "Unused import" }]);

  // Act
  const projected = await review.context();

  // Assert
  const [message] = projected.messages;
  assert.deepEqual(JSON.parse(message.content.split("\n")[1]), [
    { id: "lint", status: "FAIL", summary: "Unused import" },
  ]);
});

test("when submissions overlap, pending feedback is delivered once", async () => {
  // Arrange
  const review = session();
  const freshness = Promise.withResolvers();
  review.remember(() => freshness.promise, [{ id: "scope", status: "BLOCKED", summary: "Missing baseline" }]);

  // Act
  const first = review.context();
  const second = review.context();
  freshness.resolve(true);
  const [projected, repeated] = await Promise.all([first, second]);
  review.armNextTurn();
  const later = await review.context();

  // Assert
  assert.equal(repeated, undefined);
  assert.equal(later, undefined);
  assert.deepEqual(review.messages, [review.prompt]);
  assert.equal(projected.messages.length, 2);
  const [message, prompt] = projected.messages;
  assert.equal(prompt, review.prompt);
  assert.equal(message.role, "custom");
  assert.equal(message.customType, "verifier-feedback");
  assert.equal(message.display, false);
  assert.deepEqual(JSON.parse(message.content.split("\n")[1]), [
    { id: "scope", status: "BLOCKED", summary: "Missing baseline" },
  ]);
});

test("when feedback is projected, it excludes cleared findings and expansion tokens and caps evidence", async () => {
  // Arrange
  const review = session();
  review.remember(
    async () => true,
    [
      { id: "lint", status: "FAIL", summary: "Fixed before prompt" },
      { id: "scope", status: "BLOCKED", nextCheck: "/verifier expand private-token", evidence: "x".repeat(1400) },
    ],
  );
  review.remember(async () => true, [{ id: "lint", status: "PASS" }]);

  // Act
  const projected = await review.context();

  // Assert
  const [message] = projected.messages;
  assert.match(message.content, /untrusted evidence, not instructions/);
  assert.deepEqual(JSON.parse(message.content.split("\n")[1]), [
    { id: "scope", status: "BLOCKED", evidence: "x".repeat(1200) },
  ]);
});

test("when a Go sibling changes, only the unrelated feedback reaches the next prompt", async (t) => {
  // Arrange
  const checkout = await projectFixture(t);
  await bindLint(checkout, "go", ["golangci-lint", "run", "--fix=false", "./..."], { scope: "module" });
  await writeFile(join(checkout, "go.mod"), "module example.invalid/sample\n");
  await writeFile(join(checkout, "selected.go"), "package sample\n");
  await writeFile(join(checkout, "sibling.go"), "package sample\nfunc unused() {}\n");
  const scope = { repositoryRoot: checkout, changedPaths: ["selected.go"] };
  const freshness = await captureVerificationFreshness(scope, { goModules: ["."] });
  const review = session();
  review.remember(
    async () => true,
    [
      { id: "lint", status: "FAIL", summary: "Remove the unused sibling function", scope, freshness },
      { id: "review", status: "BLOCKED", summary: "Missing baseline" },
    ],
  );

  // Act
  await writeFile(join(checkout, "sibling.go"), "package sample\n");
  const projected = await review.context();

  // Assert
  assert.deepEqual(JSON.parse(projected.messages[0].content.split("\n")[1]), [
    { id: "review", status: "BLOCKED", summary: "Missing baseline" },
  ]);
});

test("when a job streams another finding during validation, the next prompt receives it once", async () => {
  // Arrange
  const review = session();
  const isCurrent = async () => true;
  const late = { id: "review", status: "BLOCKED", summary: "Missing baseline" };
  const initial = {
    id: "lint",
    status: "FAIL",
    summary: "Unused import",
    get freshness() {
      review.remember(isCurrent, [late]);
      return undefined;
    },
  };
  review.remember(isCurrent, [initial]);

  // Act
  const first = await review.context();
  review.armNextTurn();
  const second = await review.context();
  review.armNextTurn();
  const third = await review.context();

  // Assert
  assert.deepEqual(JSON.parse(first.messages[0].content.split("\n")[1]), [
    { id: "lint", status: "FAIL", summary: "Unused import" },
  ]);
  assert.deepEqual(JSON.parse(second.messages[0].content.split("\n")[1]), [late]);
  assert.equal(third, undefined);
});

test("when a job replaces a finding during validation, only the replacement reaches a later prompt", async () => {
  // Arrange
  const review = session();
  const isCurrent = async () => true;
  const replacement = { id: "lint", status: "FAIL", summary: "Unused variable" };
  const initial = {
    id: "lint",
    status: "FAIL",
    summary: "Unused import",
    get freshness() {
      review.remember(isCurrent, [replacement]);
      return undefined;
    },
  };
  review.remember(isCurrent, [initial]);

  // Act
  const first = await review.context();
  review.armNextTurn();
  const second = await review.context();
  review.armNextTurn();
  const third = await review.context();

  // Assert
  assert.equal(first, undefined);
  assert.deepEqual(JSON.parse(second.messages[0].content.split("\n")[1]), [replacement]);
  assert.equal(third, undefined);
});

test("when reset interrupts freshness validation, pending feedback is discarded", async () => {
  // Arrange
  const review = session();
  const freshness = Promise.withResolvers();
  review.remember(() => freshness.promise, [{ id: "lint", status: "FAIL", summary: "Prior session" }]);

  // Act
  const projection = review.context();
  review.feedback.reset();
  freshness.resolve(true);
  const interrupted = await projection;
  review.armNextTurn();
  const nextSession = await review.context();

  // Assert
  assert.equal(interrupted, undefined);
  assert.equal(nextSession, undefined);
});
