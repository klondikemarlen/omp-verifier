import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

function readPinnedSource(commit, path) {
  try {
    const bytes = execFileSync("git", ["show", `${commit}:${path}`], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (bytes.includes(0)) return undefined;
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

function localInvoiceFixture(source) {
  // Accept only this complete test shape. Keep every import in the comparison,
  // and reject unknown statements rather than interpreting arbitrary TypeScript.
  const [assertImport, testImport, ...body] = source.split("\n");
  if (assertImport !== 'import assert from "node:assert/strict";'
    || testImport !== 'import test from "node:test";') return undefined;

  const retainedImports = [];
  while (/^import "(?:\.\.\/|\.\/)[\w./-]+";$/.test(body[0])) {
    retainedImports.push(body.shift());
  }

  const [blank, testDeclaration, fixture, assertion, close, end] = body;
  if (body.length !== 6 || blank !== "" || end !== "" || close !== "});"
    || testDeclaration !== 'test("preserves invoice amount", () => {') return undefined;

  const fixtureAmount = fixture.match(/^ {2}const invoice = \{ amount: (0|[1-9]\d*) \};$/)?.[1];
  const expectedAmount = assertion.match(/^ {2}assert\.equal\(invoice\.amount, (0|[1-9]\d*)\);$/)?.[1];
  if (fixtureAmount === undefined || fixtureAmount !== expectedAmount) return undefined;
  return { amount: fixtureAmount, imports: retainedImports.join("\n") };
}

function classifyTip(scope, paths) {
  if (scope?.reviewScope !== "commit" || !SHA.test(scope.comparisonCommit) || !SHA.test(scope.headCommit)
    || !Array.isArray(paths) || !Array.isArray(scope.changedPaths)
    || JSON.stringify(paths) !== JSON.stringify(scope.changedPaths)
    || paths.length !== 1 || !/^tests\/[\w-]+\.test\.ts$/.test(paths[0])
    || scope.wholeFilePaths?.length || scope.renames?.length) {
    return { status: "BLOCKED", summary: "The selected paths do not prove an isolated fixture substitution." };
  }

  const [path] = paths;
  const before = readPinnedSource(scope.comparisonCommit, path);
  const after = readPinnedSource(scope.headCommit, path);
  if (before === undefined || after === undefined) {
    return { status: "BLOCKED", summary: "Pinned text is unavailable." };
  }

  const previousFixture = localInvoiceFixture(before);
  const currentFixture = localInvoiceFixture(after);
  if (!previousFixture || !currentFixture || previousFixture.imports !== currentFixture.imports
    || previousFixture.amount === currentFixture.amount) {
    return { status: "BLOCKED", summary: "The change is not a proven local fixture and assertion substitution." };
  }

  return { status: "N/A", summary: "Only the local invoice amount and direct assertion changed." };
}

const scope = JSON.parse(process.env.OMP_VERIFIER_PR_SCOPE ?? "null");
const paths = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS ?? "null");
const result = classifyTip(scope, paths);
appendFileSync(new URL("./predicate-calls.jsonl", import.meta.url), `${JSON.stringify({ scope, paths, ...result })}\n`);
console.log(JSON.stringify(result));
