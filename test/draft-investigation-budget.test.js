import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { validateSemanticCitations } from "#root/omp-plugin/semantic-citations.js";
import { captureSemanticContext } from "#root/omp-plugin/semantic-context.js";
import { readDeliveryProjectText } from "#root/omp-plugin/semantic-project-source.js";

import { projectFixture } from "./project-lint-fixture.js";

import draftInvestigation from "#root/omp-plugin/draft-investigation.js";

test("when draft lookups run out, the last page is citable but further reads and searches are denied", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const path = "controller.js";
  await writeFile(join(root, path), "accept();\nreject();");
  const { sha256 } = await readDeliveryProjectText(root, path);
  const review = draftInvestigation(root, { files: [{ path, sha256 }], complete: true }, {}, t.signal);
  const invalid = { toolName: "read_draft", arguments: { path: "missing.js" } };
  const search = { toolName: "search_draft", arguments: { literal: "accept" } };
  const read = { toolName: "read_draft", arguments: { path, line: 2 } };
  const citation = { path, line: 2, quote: "reject();" };

  // Act
  for (let count = 0; count < 14; count++) {
    await review.respond(invalid);
  }
  const penultimate = await review.respond(search);
  const finalPage = await review.respond(read);
  const evidenceAtLimit = structuredClone(review.initialContext);

  // Assert
  assert.equal(penultimate.remainingLookups, 1);
  assert.equal(finalPage.remainingLookups, 0);
  assert.deepEqual(finalPage.lines, ["2|reject();"]);
  assert.match(finalPage.instruction, /Submit your verdict using the captured evidence/);
  assert.match(finalPage.instruction, /return BLOCKED and name the missing prerequisite/);
  assert.equal(validateSemanticCitations([citation], review.initialContext)[0].line, 2);

  // Act
  const deniedRead = await review.respond({ toolName: "read_draft", arguments: { path, line: 1 } });
  const deniedSearch = await review.respond(search);
  const deniedTrailingRead = await review.respond(read);

  // Assert
  assert.equal(deniedTrailingRead.error, "Draft lookup budget exhausted");
  assert.equal(deniedRead.error, "Draft lookup budget exhausted");
  assert.equal(deniedSearch.error, "Draft lookup budget exhausted");
  assert.deepEqual(review.initialContext, evidenceAtLimit);
});

test("production draft capture indexes referenced guides for explicit reads without exposing unrelated documents", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const linked = "docs/references/linked.md";
  const named = "docs/references/named.md";
  const privatePath = "docs/references/private.md";
  const quote = "Use a labeled result.";
  await mkdir(join(root, "docs", "references"), { recursive: true });
  await writeFile(join(root, "answer.js"), "accept();");
  await writeFile(join(root, "AGENTS.md"), `Follow [the guide](./${linked}#results) and \`${named}\`.\n`);
  for (const path of [linked, named, privatePath]) {
    await writeFile(join(root, path), `# Results\n${quote}`);
  }
  const scope = { repositoryRoot: root, changedPaths: ["answer.js"] };

  // Act
  const { context } = await captureSemanticContext({ ...scope, includeReferenceGuides: true });
  const draft = draftInvestigation(root, context.sourceInventory, context, t.signal);
  const search = await draft.respond({ toolName: "search_draft", arguments: { literal: quote } });
  const read = await draft.respond({ toolName: "read_draft", arguments: { path: named, line: 2 } });
  const denied = await draft.respond({ toolName: "read_draft", arguments: { path: privatePath } });

  // Assert
  assert.deepEqual(
    context.sourceInventory.files.filter(({ path }) => path.startsWith("docs/")).map(({ path }) => path),
    [linked, named],
  );
  assert.deepEqual(search.matches, []);
  assert.deepEqual(read.lines, [`2|${quote}`]);
  assert.equal(denied.error, "Unknown indexed source or invalid line");
  assert.deepEqual(validateSemanticCitations([{ path: named, line: 2, quote }], draft.initialContext), [
    { path: named, line: 2, quote },
  ]);
});

test("default capture leaves referenced guides out of the inventory", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  await mkdir(join(root, "docs", "references"), { recursive: true });
  await writeFile(join(root, "answer.js"), "accept();");
  await writeFile(join(root, "AGENTS.md"), "Follow `docs/references/named.md`.");
  await writeFile(join(root, "docs/references/named.md"), "Use a labeled result.");

  // Act
  const { context } = await captureSemanticContext({ repositoryRoot: root, changedPaths: ["answer.js"] });

  // Assert
  assert.ok(context.sourceInventory.files.every(({ path }) => !path.startsWith("docs/")));
});

test("a guide edited after capture cannot supply evidence", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const linked = "docs/references/linked.md";
  await mkdir(join(root, "docs", "references"), { recursive: true });
  await writeFile(join(root, "answer.js"), "accept();");
  await writeFile(join(root, "AGENTS.md"), `Follow [the guide](./${linked}).`);
  await writeFile(join(root, linked), "Use a labeled result.");
  const { context } = await captureSemanticContext({
    repositoryRoot: root,
    changedPaths: ["answer.js"],
    includeReferenceGuides: true,
  });
  const draft = draftInvestigation(root, context.sourceInventory, context, t.signal);
  await writeFile(join(root, linked), "The captured guide changed.");

  // Act
  const stale = draft.respond({ toolName: "read_draft", arguments: { path: linked } });

  // Assert
  await assert.rejects(stale, /Draft source unavailable or changed: docs\/references\/linked.md/);
});
