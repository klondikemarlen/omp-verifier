import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { referencedDraftGuides } from "#root/omp-plugin/draft-reference-guides.js";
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

test("when guide reads are enabled, capture indexes referenced guides without exposing unrelated documents", async (t) => {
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

  // Assert
  assert.deepEqual(
    context.sourceInventory.files.filter(({ path }) => path.startsWith("docs/")).map(({ path }) => path),
    [linked, named],
  );
});

test("when guidance is nested, Markdown links resolve from its directory", () => {
  // Arrange
  const guidance = [
    { path: "src/AGENTS.md", content: "[local](docs/references/private.md) [shared](../docs/references/shared.md)" },
  ];

  // Act
  const guides = referencedDraftGuides({ projectGuidance: guidance });

  // Assert
  assert.deepEqual([...guides], ["docs/references/shared.md"]);
});

async function draftWithGuide(t, path, content, guidance, code = "accept();") {
  const root = await projectFixture(t);
  await mkdir(join(root, "docs", "references"), { recursive: true });
  await writeFile(join(root, "answer.js"), code);
  await writeFile(join(root, "AGENTS.md"), guidance);
  await writeFile(join(root, path), content);
  const { context } = await captureSemanticContext({
    repositoryRoot: root,
    changedPaths: ["answer.js"],
    includeReferenceGuides: true,
  });
  return draftInvestigation(root, context.sourceInventory, context, t.signal);
}

test("when code and a guide match, search returns only code", async (t) => {
  // Arrange
  const draft = await draftWithGuide(
    t,
    "docs/references/named.md",
    "Use a labeled result.",
    "Follow `docs/references/named.md`.",
    "// Use a labeled result.",
  );

  // Act
  const search = await draft.respond({ toolName: "search_draft", arguments: { literal: "Use a labeled result." } });
  const guide = await draft.respond({ toolName: "read_draft", arguments: { path: "docs/references/named.md" } });

  // Assert
  assert.deepEqual(search.matches, [{ path: "answer.js", line: 1 }]);
  assert.deepEqual(guide.lines, ["1|Use a labeled result."]);
});

test("when guidance omits a guide, reviewers cannot read it", async (t) => {
  // Arrange
  const path = "docs/references/private.md";
  const draft = await draftWithGuide(t, path, "Private material", "Not a link: ](docs/references/private.md)");

  // Act
  const denied = await draft.respond({ toolName: "read_draft", arguments: { path } });

  // Assert
  assert.equal(denied.error, "Unknown indexed source or invalid line");
});

test("when only a comment and fenced example name a guide, it remains unreadable", async (t) => {
  // Arrange
  const path = "docs/references/private.md";
  const guidance = "<!-- [private](docs/references/private.md) -->\n\n```md\n`docs/references/private.md`\n```";
  const draft = await draftWithGuide(t, path, "Private material", guidance);

  // Act
  const denied = await draft.respond({ toolName: "read_draft", arguments: { path } });

  // Assert
  assert.equal(denied.error, "Unknown indexed source or invalid line");
});

test("when only image alt text names a guide, it remains unreadable", async (t) => {
  // Arrange
  const path = "docs/references/private.md";
  const draft = await draftWithGuide(t, path, "Private material", "![`docs/references/private.md`](example.png)");

  // Act
  const denied = await draft.respond({ toolName: "read_draft", arguments: { path } });

  // Assert
  assert.equal(denied.error, "Unknown indexed source or invalid line");
});

test("when a reviewer reads a referenced guide, its line becomes citable", async (t) => {
  // Arrange
  const named = "docs/references/named.md";
  const quote = "Use a labeled result.";
  const draft = await draftWithGuide(t, named, `# Results\n${quote}`, `Follow \`${named}\`.`);

  const beforeRead = structuredClone(draft.initialContext);

  // Act
  const read = await draft.respond({ toolName: "read_draft", arguments: { path: named, line: 2 } });

  // Assert
  assert.throws(
    () => validateSemanticCitations([{ path: named, line: 2, quote }], beforeRead),
    /docs\/references\/named\.md:2 is not in the captured evidence/,
  );
  assert.deepEqual(read.lines, [`2|${quote}`]);
  assert.deepEqual(validateSemanticCitations([{ path: named, line: 2, quote }], draft.initialContext), [
    { path: named, line: 2, quote },
  ]);
});

test("when binding guidance changes, reviewers can read the guide named by its current source", async (t) => {
  // Arrange
  const root = await projectFixture(t);
  const path = "docs/references/current.md";
  await mkdir(join(root, "docs", "references"), { recursive: true });
  await writeFile(join(root, path), "Keep source order.");
  await writeFile(join(root, "AGENTS.md"), `See [order](${path}).`);
  await writeFile(join(root, "answer.js"), "accept();");
  const { context } = await captureSemanticContext({
    repositoryRoot: root,
    changedPaths: ["AGENTS.md", "answer.js"],
    includeReferenceGuides: true,
  });
  const review = draftInvestigation(root, context.sourceInventory, context, t.signal);

  // Act
  const page = await review.respond({ toolName: "read_draft", arguments: { path } });

  // Assert
  assert.deepEqual(page.lines, ["1|Keep source order."]);
});

test("when capture uses defaults, referenced guides stay out of the inventory", async (t) => {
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

test("when a guide changes after capture, it cannot supply evidence", async (t) => {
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
