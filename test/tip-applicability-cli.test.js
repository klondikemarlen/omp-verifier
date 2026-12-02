import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { createRequestIntent } from "#root/omp-plugin/request-intent.js";

const CLI = join(process.cwd(), "bin/omp-verifier.js");
const INVOICE_TEST = "tests/invoice.test.ts";
const BOUNDARY = "invoice-standards:module-boundary";
const ASSERTIONS = "invoice-standards:assertions";
const FIXTURES = "invoice-standards:fixtures";
const TAX_IMPORT = 'import "../src/tax.js";\n';
const STANDARDS = [
  [BOUNDARY, "Check whether this change introduces or moves a dependency across module boundaries."],
  [ASSERTIONS, "Check that the assertion tests the invoice amount directly."],
  [FIXTURES, "Check that the test creates its invoice fixture locally."],
];

function invoiceTest(amount, crossModuleImport = "") {
  return `import assert from "node:assert/strict";
import test from "node:test";
${crossModuleImport}
test("preserves invoice amount", () => {
  const invoice = { amount: ${amount} };
  assert.equal(invoice.amount, ${amount});
});
`;
}

async function fixture(t) {
  const sandbox = await mkdtemp(join(tmpdir(), "verifier-tip-applicability-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, "project");
  const packageDirectory = join(sandbox, "node_modules");
  const provider = join(packageDirectory, "invoice-standards");
  const predicate = join(provider, "applicability.mjs");
  const predicateLog = join(provider, "predicate-calls.jsonl");
  await mkdir(provider, { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  await mkdir(join(root, "src"));
  await copyFile(new URL("./tip-applicability-fixture.mjs", import.meta.url), predicate);
  await writeFile(predicateLog, "");

  const verifications = [];
  for (const [id, question] of STANDARDS) {
    const name = id.split(":")[1];
    const source = `./${name}.md`;
    const contract = `./${name}.json`;
    await writeFile(join(provider, source), `${question}\n`);
    await writeFile(join(provider, contract), JSON.stringify({
      version: 1,
      standardId: id,
      source,
      gold: question,
      requiredContext: ["changed-code"],
      rubric: [{ id: name, question }],
    }));
    verifications.push({
      id,
      label: name,
      description: question,
      mode: "agentic",
      contract,
      pathTriggers: ["tests/*.test.ts"],
      ...(id === BOUNDARY ? { tipApplicability: "./applicability.mjs" } : {}),
    });
  }
  await writeFile(join(provider, "package.json"), JSON.stringify({
    name: "invoice-standards",
    version: "1.0.0",
    omp: { extensions: ["./index.js"], verifications },
  }));

  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Verifier Tests", "-c", "user.email=verifier@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args,
  ], { cwd: root, encoding: "utf8" }).trim();
  const write = (path, source) => writeFile(join(root, path), source);
  const commit = message => {
    git("add", ".");
    git("commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "--initial-branch=main");
  await write(INVOICE_TEST, invoiceTest(100));
  await write("src/tax.js", "export const calculateTax = amount => amount * 0.05;\n");
  const base = commit("Invoice baseline");

  let runIndex = 0;
  async function review(args = ["automatic", "--base", base]) {
    const cache = join(sandbox, `semantic-${++runIndex}`);
    const env = {
      ...process.env,
      PI_CODING_AGENT_DIR: join(sandbox, "agent"),
      OMP_VERIFIER_PACKAGE_DIRECTORY: packageDirectory,
      OMP_VERIFIER_SEMANTIC_CACHE: cache,
    };
    const run = (...argv) => spawnSync(process.execPath, [CLI, ...argv], { cwd: root, env, encoding: "utf8" });
    const execution = run(...args, "--reporter", "json");
    assert.equal(execution.status, 0, execution.error ?? `${execution.stderr}\n${execution.stdout}`);
    const results = JSON.parse(execution.stdout);
    const assertions = results.find(({ id }) => id === ASSERTIONS);
    assert.equal(assertions?.status, "PENDING", execution.stdout);
    const requestsDirectory = dirname(assertions.reviewRequest.path);
    const requests = await readdir(requestsDirectory);
    const packets = await Promise.all(requests.map(async path => {
      const { payload } = JSON.parse(await readFile(join(requestsDirectory, path), "utf8"));
      return payload.check.id;
    }));
    const boundary = results.find(({ id }) => id === BOUNDARY);
    const packetCount = packets.filter(id => id === BOUNDARY).length;
    let pageCount = 0;
    if (boundary?.reviewRequest) {
      const firstPage = run("review", boundary.reviewRequest.path, "--page", "0", "--reporter", "text");
      assert.equal(firstPage.status, 0, firstPage.error ?? firstPage.stderr);
      const page = firstPage.stdout.match(/^Page index: 0 of (\d+) \(zero-based\)$/m);
      assert.ok(page, firstPage.stdout);
      pageCount = Number(page[1]);
    }

    return { results, packets, boundary, packetCount, pageCount };
  }

  return { base, root, commit, write, review, predicate, predicateLog };
}

function assertReview(t, name, review, { boundary, mode }) {
  const { results, packets, packetCount, pageCount } = review;
  assert.deepEqual(results.map(({ id }) => id).sort(), [ASSERTIONS, FIXTURES, BOUNDARY].sort());
  const expectedStatus = boundary ? "PENDING" : "SUPPRESSED";
  assert.equal(review.boundary.status, expectedStatus, review.boundary.evidence ?? review.boundary.summary);
  assert.deepEqual(packets.sort(), (boundary ? [ASSERTIONS, FIXTURES, BOUNDARY] : [ASSERTIONS, FIXTURES]).sort());

  for (const independent of results.filter(({ id }) => id !== BOUNDARY)) {
    assert.equal(independent.status, "PENDING", independent.evidence);
    assert.equal(independent.scope.reviewScope, mode);
    assert.ok(independent.matches.some(({ path }) => path === INVOICE_TEST));
  }

  assert.equal(review.boundary.scope.reviewScope, mode);
  assert.ok(review.boundary.matches.some(({ path }) => path === INVOICE_TEST));
  assert.equal(packetCount, boundary ? 1 : 0);
  assert.equal(pageCount > 0, boundary);
  if (!boundary) assert.equal(pageCount, 0);
  t.diagnostic(`${name}: boundary packets=${packetCount}, pages=${pageCount}; assertions and fixtures PENDING`);
}

async function predicateCalls(path) {
  const text = (await readFile(path, "utf8")).trim();
  return text ? text.split("\n").map(line => JSON.parse(line)) : [];
}

test("when fixture and import changes share a path, only the isolated fixture tip skips the boundary packet", async t => {
  // Arrange
  const { base, commit, write, review, predicateLog } = await fixture(t);
  await write(INVOICE_TEST, invoiceTest(125));
  const fixtureHead = commit("Adjust local fixture and direct assertion");
  // Act
  const fixtureTip = await review();
  const fixtureFinal = await review(["automatic", "--base", base, "--final-review"]);
  const intent = await createRequestIntent({ sessionId: randomUUID(), prompt: "Review this delivery in full." });
  t.after(() => rm(dirname(intent.path), { recursive: true, force: true }));
  const fixtureFull = await review(["automatic", "--base", base, "--full", "--request", intent.handle]);
  const fixtureDraft = await review(["automatic", "--base", base, INVOICE_TEST]);

  await write(INVOICE_TEST, invoiceTest(125, TAX_IMPORT));
  const importHead = commit("Add a cross-module import at the identical test path");
  const importTip = await review();
  const importFinal = await review(["automatic", "--base", base, "--final-review"]);

  await write(INVOICE_TEST, invoiceTest(150, TAX_IMPORT));
  const laterHead = commit("Change only local values after the earlier import");
  const laterTip = await review();
  const cumulativeFinal = await review(["automatic", "--base", base, "--final-review"]);

  // Assert
  assertReview(t, "fixture-only ordinary tip", fixtureTip, { boundary: false, mode: "commit" });
  assertReview(t, "fixture-only final", fixtureFinal, { boundary: true, mode: "final" });
  assertReview(t, "fixture-only explicit --full tip", fixtureFull, { boundary: true, mode: "commit" });
  assertReview(t, "fixture-only changed-files audit", fixtureDraft, { boundary: true });
  assertReview(t, "cross-module import ordinary tip", importTip, { boundary: true, mode: "commit" });
  assertReview(t, "cross-module import final", importFinal, { boundary: true, mode: "final" });
  assertReview(t, "local tip after earlier import", laterTip, { boundary: false, mode: "commit" });
  assertReview(t, "cumulative final retaining the earlier import", cumulativeFinal, { boundary: true, mode: "final" });

  assert.deepEqual((await predicateCalls(predicateLog)).map(({ scope, paths, status }) => ({
    comparison: scope.comparisonCommit,
    head: scope.headCommit,
    paths,
    status,
  })), [
    { comparison: base, head: fixtureHead, paths: [INVOICE_TEST], status: "N/A" },
    { comparison: fixtureHead, head: importHead, paths: [INVOICE_TEST], status: "BLOCKED" },
    { comparison: importHead, head: laterHead, paths: [INVOICE_TEST], status: "N/A" },
  ]);
});

test("when the project requires a boundary check, a proven local substitution retains its packet", async t => {
  // Arrange
  const { commit, write, review, predicateLog } = await fixture(t);
  await write(".omp-verifier.json", JSON.stringify({ requirements: [{ id: BOUNDARY, path: INVOICE_TEST }] }));
  const requiredBase = commit("Require boundary review for invoice tests");
  await write(INVOICE_TEST, invoiceTest(125));
  commit("Change the local fixture and assertion");

  // Act
  const required = await review(["automatic", "--base", requiredBase]);

  // Assert
  assertReview(t, "project-required boundary", required, { boundary: true, mode: "commit" });
  assert.deepEqual(await predicateCalls(predicateLog), []);
});

test("when a helper moves outside the path trigger, a local fixture edit retains boundary review", async t => {
  // Arrange
  const { root, base, commit, write, review, predicateLog } = await fixture(t);
  await rename(join(root, "src/tax.js"), join(root, "src/tax-policy.js"));
  await write(INVOICE_TEST, invoiceTest(125));
  commit("Move the tax helper and update the invoice fixture");

  // Act
  const moved = await review(["automatic", "--base", base]);

  // Assert
  assertReview(t, "helper move with local fixture edit", moved, { boundary: true, mode: "commit" });
  assert.deepEqual(await predicateCalls(predicateLog), []);
});

test("when the fixture expression is ambiguous, the boundary review stays eligible", async t => {
  // Arrange
  const { commit, write, review, predicateLog } = await fixture(t);
  const ambiguous = invoiceTest(125).replace("amount: 125", 'amount: Number("125")');
  await write(INVOICE_TEST, ambiguous);
  commit("Compute the fixture amount instead of substituting a literal");

  // Act
  const result = await review();

  // Assert
  assertReview(t, "ambiguous fixture expression", result, { boundary: true, mode: "commit" });
  assert.deepEqual((await predicateCalls(predicateLog)).map(({ status }) => status), ["BLOCKED"]);
});

test("when committed text is unavailable, the coordinator keeps boundary review", async t => {
  // Arrange
  const { commit, write, review, predicateLog } = await fixture(t);
  await write(INVOICE_TEST, Buffer.from("non-text fixture\0"));
  const unreadableBase = commit("Store a non-text fixture");
  await write(INVOICE_TEST, invoiceTest(125));
  commit("Replace it with a text fixture");

  // Act
  const result = await review(["automatic", "--base", unreadableBase]);

  // Assert
  assertReview(t, "unavailable comparison text", result, { boundary: true, mode: "commit" });
  assert.deepEqual(await predicateCalls(predicateLog), []);
});

test("when the predicate does not return a clean successful N/A, the boundary packet is prepared", async t => {
  // Arrange
  const { commit, write, review, predicate, predicateLog } = await fixture(t);
  await write(INVOICE_TEST, invoiceTest(125));
  commit("Change the local fixture and assertion");

  const notApplicable = JSON.stringify({ status: "N/A", summary: "Only the fixture changed." });
  const responses = [
    { name: "invalid JSON", stdout: "N/A" },
    { name: "N/A with blank summary", stdout: JSON.stringify({ status: "N/A", summary: " " }) },
    { name: "nonzero exit with N/A", stdout: notApplicable, code: 1 },
    { name: "stderr with N/A", stdout: notApplicable, stderr: "Pinned source was incomplete." },
    { name: "PASS instead of N/A", stdout: JSON.stringify({ status: "PASS", summary: "No issue was found." }) },
  ];

  for (const { name, stdout, stderr = "", code = 0 } of responses) {
    await t.test(name, async t => {
      await writeFile(predicateLog, "");
      await writeFile(predicate, `
import { appendFileSync } from "node:fs";
appendFileSync(new URL("./predicate-calls.jsonl", import.meta.url), "called\\n");
process.stdout.write(${JSON.stringify(stdout)});
process.stderr.write(${JSON.stringify(stderr)});
process.exitCode = ${code};
`);

      // Act
      const result = await review();

      // Assert
      assertReview(t, name, result, { boundary: true, mode: "commit" });
      assert.equal(await readFile(predicateLog, "utf8"), "called\n");
    });
  }
});
