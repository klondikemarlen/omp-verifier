import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { validateSemanticCitations } from "#root/omp-plugin/semantic-citations.js";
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
  const repeated = review.respond(read);

  // Assert
  await assert.rejects(repeated, /exhausted 16 lookups before reaching a verdict/);
  assert.equal(deniedRead.error, "Draft lookup budget exhausted");
  assert.equal(deniedSearch.error, "Draft lookup budget exhausted");
  assert.deepEqual(review.initialContext, evidenceAtLimit);
});
