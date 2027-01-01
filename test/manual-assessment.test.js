import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { readSemanticDiagnostics } from "#root/omp-plugin/semantic-diagnostics.js";
import { completeSemanticEvaluation, prepareSemanticEvaluation } from "#root/omp-plugin/semantic-evaluations.js";
import { discoverVerificationChecks } from "#root/omp-plugin/verification-catalog.js";

import { assessSemanticRequest } from "#root/omp-plugin/manual-assessment.js";

const CLI = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));
const CHECK_ID = "publisher:nonnegative";
const MODEL = "provider/reviewer";
const FILE = "value.js";
const SOURCE = "export const value = 2;";
const EVALUATIONS = new URL("../omp-plugin/semantic-evaluations.js", import.meta.url);
const PULL_REQUEST = "https://github.com/upstream/project/pull/42";

async function makeFixture(t, { cost } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "omp-manual-assessment-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const packageDirectory = join(cwd, "plugins");
  const provider = join(packageDirectory, "publisher");
  const files = {
    [join(provider, "package.json")]: JSON.stringify({
      name: "publisher",
      version: "1.0.0",
      omp: {
        extensions: ["./index.js"],
        verifications: [
          {
            id: CHECK_ID,
            mode: "agentic",
            cost,
            label: "Nonnegative Values",
            description: "Check exported values against the lower bound.",
            contract: "./contract.json",
            pathTriggers: [FILE],
          },
        ],
      },
    }),
    [join(provider, "contract.json")]: JSON.stringify({
      version: 1,
      standardId: CHECK_ID,
      source: "./standard.md",
      gold: "Exported values must be nonnegative.",
      requiredContext: ["changed-code"],
      rubric: [{ id: "minimum", question: "Is the exported value at least zero?" }],
    }),
    [join(provider, "standard.md")]: "Values must be nonnegative.\n",
    [join(cwd, FILE)]: `${SOURCE}\n`,
  };
  for (const [path, contents] of Object.entries(files)) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  const { checks } = await discoverVerificationChecks({ packageDirectory });
  return { cwd, packageDirectory, check: checks.find((check) => check.id === CHECK_ID) };
}

async function prepareRequest({ cwd, check }, automaticScope) {
  const result = await prepareSemanticEvaluation({ cwd, check, changedPaths: [FILE], automaticScope });
  return result.reviewRequest;
}

function assessOptions(cwd, request) {
  return { cwd, requestPath: request.path, model: MODEL };
}

function submitVerdict(
  { cwd, requestPath, leaseOwner, initialPath },
  requestId,
  summary = "The exported value satisfies the standard.",
) {
  const assessment = {
    requestId,
    status: "PASS",
    summary,
    rationale: "The captured export is two, greater than zero.",
    citations: [{ path: FILE, line: 1, quote: SOURCE }],
  };
  if (initialPath) {
    const output = execFileSync(
      process.execPath,
      [CLI, "evaluate", requestPath, "--assessment", JSON.stringify(assessment)],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          OMP_VERIFIER_ASSESSMENT_OWNER: leaseOwner,
          OMP_VERIFIER_ONE_SHOT_REQUEST: initialPath,
        },
      },
    );
    return JSON.parse(output)[0];
  }

  const stdout = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { completeSemanticEvaluation } from ${JSON.stringify(EVALUATIONS.href)};
    const [requestPath, assessment] = process.argv.slice(1);
    const result = await completeSemanticEvaluation({ cwd: process.cwd(), requestPath, assessment: JSON.parse(assessment) });
    console.log(JSON.stringify(result));
  `,
      requestPath,
      JSON.stringify(assessment),
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, OMP_VERIFIER_ASSESSMENT_OWNER: leaseOwner },
    },
  );
  return JSON.parse(stdout);
}

test("when a leased request receives submissions from competing reviewers, only the owner's first verdict is retained after exit", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const { cwd } = fixture;
  const request = await prepareRequest(fixture);
  const options = assessOptions(cwd, request);
  const duplicateDispatch = t.mock.fn();
  const wrongAssessment = {
    requestId: request.requestId,
    status: "BLOCKED",
    summary: "Not the lease owner's assessment",
  };

  // Act and Assert
  assert.equal((await readSemanticDiagnostics(options)).pickup, "unconfirmed");

  // Act
  const result = await assessSemanticRequest(options, async (dispatch) => {
    const duplicate = await assessSemanticRequest(options, duplicateDispatch);
    const ordinary = await completeSemanticEvaluation({ cwd, requestPath: request.path, assessment: wrongAssessment });
    const wrongOwner = submitVerdict({ ...dispatch, leaseOwner: "wrong-owner" }, request.requestId);
    const candidate = submitVerdict(dispatch, request.requestId);
    const afterCandidate = await readSemanticDiagnostics({ cwd, requestPath: request.path });
    const repeatedCandidate = submitVerdict(
      dispatch,
      request.requestId,
      "A duplicate cannot replace the first verdict.",
    );

    assert.equal(duplicate.status, "PENDING");
    assert.equal(ordinary.status, "PENDING");
    assert.equal(wrongOwner.status, "BLOCKED");
    assert.match(wrongOwner.evidence, /does not hold this exact request/);
    assert.equal(candidate.status, "PASS");
    assert.equal(afterCandidate.status, "PENDING");
    if (process.platform === "linux") assert.equal(afterCandidate.pickup, "running");
    assert.equal(repeatedCandidate.summary, candidate.summary);
  });
  const retained = await assessSemanticRequest(options, duplicateDispatch);

  // Assert
  assert.equal(result.status, "PASS");
  assert.equal(result.evaluation.requestId, request.requestId);
  assert.equal(result.summary, "The exported value satisfies the standard.");
  assert.deepEqual(retained, result);
  assert.equal((await readSemanticDiagnostics(options)).pickup, null);
  assert.equal(duplicateDispatch.mock.callCount(), 0);
});

async function configureRoles(t, cwd, roles) {
  const tools = join(cwd, "tools");
  await mkdir(tools);
  await writeFile(
    join(tools, "omp"),
    '#!/bin/sh\n[ "$*" = "config get modelRoles --json" ] || exit 1\ncat roles.json\n',
    { mode: 0o700 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = [tools, previousPath].join(delimiter);
  t.after(() => {
    process.env.PATH = previousPath;
  });
  const roleSettings = join(cwd, "roles.json");
  await writeFile(roleSettings, JSON.stringify({ value: roles }));
  return roleSettings;
}

for (const { cost, role, expected } of [
  { cost: "low", role: "tiny", expected: "provider/light:low" },
  { cost: "medium", role: "smol", expected: "provider/standard" },
  { cost: "high", role: "advisor", expected: "provider/deep:high" },
  { cost: undefined, role: "advisor", expected: "provider/deep:high" },
]) {
  test(`when auto reviews a ${cost ?? "unclassified"} rule, it uses the ${role} role`, async (t) => {
    // Arrange
    const fixture = await makeFixture(t, { cost });
    await configureRoles(t, fixture.cwd, {
      tiny: "provider/light:low",
      smol: "provider/standard",
      advisor: "provider/deep:high",
    });
    const request = await prepareRequest(fixture);
    const options = { cwd: fixture.cwd, requestPath: request.path, model: "auto" };
    const mockReviewerDispatch = t.mock.fn((worker) => submitVerdict(worker, request.requestId));

    // Act
    const result = await assessSemanticRequest(options, mockReviewerDispatch);
    const diagnostics = await readSemanticDiagnostics(options);

    // Assert
    assert.equal(result.status, "PASS", result.evidence);
    assert.equal(mockReviewerDispatch.mock.calls[0].arguments[0].model, expected);
    assert.equal(diagnostics.modelSource, `modelRoles.${role}`);
  });
}

test("when a fallback responds twice, the retained verdict lists that reviewer once", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const request = await prepareRequest(fixture);
  const options = { cwd: fixture.cwd, requestPath: request.path, model: MODEL };
  const mockReviewerDispatch = (worker) => {
    worker.onReviewer("local/backup:4b");
    worker.onReviewer("local/backup:4b");
    return submitVerdict(worker, request.requestId);
  };

  // Act
  const result = await assessSemanticRequest(options, mockReviewerDispatch);
  const diagnostics = await readSemanticDiagnostics(options);

  // Assert
  assert.equal(result.status, "PASS", result.evidence);
  assert.deepEqual(diagnostics.reviewers, ["local/backup:4b"]);
});

test("when the tiny role is missing, auto blocks the low-cost rule instead of using the advisor", async (t) => {
  // Arrange
  const fixture = await makeFixture(t, { cost: "low" });
  await configureRoles(t, fixture.cwd, { advisor: "provider/deep" });
  const request = await prepareRequest(fixture);
  const options = { cwd: fixture.cwd, requestPath: request.path, model: "auto" };
  const mockReviewerDispatch = t.mock.fn();

  // Act
  const result = await assessSemanticRequest(options, mockReviewerDispatch);

  // Assert
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /modelRoles\.tiny/);
  assert.equal(mockReviewerDispatch.mock.callCount(), 0);
});

test("when an advisor binding is added after a blocked dispatch, the same request settles with the configured model and effort", async (t) => {
  // Arrange
  const fixture = await makeFixture(t, { cost: "low" });
  const { cwd } = fixture;
  const request = await prepareRequest(fixture);
  const options = { cwd, requestPath: request.path, model: "advisor" };
  const roleSettings = await configureRoles(t, cwd, { default: "provider/primary" });
  const mockReviewerDispatch = t.mock.fn((worker) => submitVerdict(worker, request.requestId));

  // Act
  const unavailable = await assessSemanticRequest(options, mockReviewerDispatch);

  // Assert
  assert.equal(unavailable.status, "BLOCKED");
  assert.match(unavailable.evidence, /modelRoles\.advisor/);
  assert.equal(mockReviewerDispatch.mock.callCount(), 0);

  // Arrange
  await writeFile(roleSettings, JSON.stringify({ value: { advisor: "provider/reviewer:high" } }));

  // Act
  const result = await assessSemanticRequest(options, mockReviewerDispatch);

  // Assert
  assert.equal(result.status, "PASS");
  assert.equal(mockReviewerDispatch.mock.calls[0].arguments[0].model, "provider/reviewer:high");
  assert.equal(result.evaluation.requestId, request.requestId);
  assert.equal((await readSemanticDiagnostics(options)).modelSource, "modelRoles.advisor");
});

test("when model lookup returns invalid configuration output, dispatch reports a safe execution error", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const request = await prepareRequest(fixture);
  const options = { cwd: fixture.cwd, requestPath: request.path, model: "advisor" };
  const settingsPath = await configureRoles(t, fixture.cwd, {});
  await writeFile(settingsPath, "PRIVATE_CONFIG_OUTPUT");
  const mockReviewerDispatch = t.mock.fn();

  // Act
  const result = await assessSemanticRequest(options, mockReviewerDispatch);

  // Assert
  assert.equal(result.status, "ERROR");
  assert.equal(mockReviewerDispatch.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CONFIG_OUTPUT/);
  assert.match(result.nextCheck, /retry the same request/);
});

test("when the selected worker settles a request, diagnostics report the model source as explicit", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const request = await prepareRequest(fixture);
  const options = { cwd: fixture.cwd, requestPath: request.path, model: "provider/selected:low" };
  const mockReviewerDispatch = t.mock.fn((worker) => submitVerdict(worker, request.requestId));

  // Act
  const result = await assessSemanticRequest(options, mockReviewerDispatch);

  // Assert
  const diagnostics = await readSemanticDiagnostics(options);
  assert.equal(result.status, "PASS", result.evidence);
  assert.equal(mockReviewerDispatch.mock.calls[0].arguments[0].model, "provider/selected:low");
  assert.equal(diagnostics.modelSource, "explicit");
});

test("when a failed dispatch succeeds on retry and its verdict is reused, rule history counts only the two dispatches", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const previousDirectory = process.env.PI_CODING_AGENT_DIR;
  const agentDirectory = await mkdtemp(join(tmpdir(), "omp-attempt-profile-"));
  process.env.PI_CODING_AGENT_DIR = agentDirectory;
  t.after(async () => {
    if (previousDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDirectory;
    await rm(agentDirectory, { recursive: true, force: true });
  });
  const request = await prepareRequest(fixture);
  const options = assessOptions(fixture.cwd, request);
  const usage = { input: 37, output: 13, cacheRead: 7, cacheWrite: 3 };

  // Act
  await assessSemanticRequest(options, () => {
    throw new Error("reviewer disconnected");
  });
  const retry = await assessSemanticRequest(options, (dispatch) => {
    dispatch.onUsage(usage);
    submitVerdict(dispatch, request.requestId);
  });

  // Assert
  assert.equal(retry.status, "PASS");

  // Act
  const retained = await assessSemanticRequest(options, () => assert.fail("retained verdict was dispatched"));

  // Assert
  assert.deepEqual(retained, retry);

  // Act
  const output = execFileSync(process.execPath, [CLI, "timings", "--rules"], { cwd: fixture.cwd, encoding: "utf8" });

  // Assert
  const report = JSON.parse(output);
  assert.equal(report.observedAttempts, 2);
  const [rule] = report.rules;
  assert.equal(rule.checkId, CHECK_ID);
  assert.equal(rule.outcomes.ERROR, 1);
  assert.equal(rule.outcomes.PASS, 1);
  assert.equal(rule.usage.measuredAttempts, 1);
  assert.equal(rule.usage.unknownAttempts, 1);
  assert.deepEqual(rule.usage.totals, usage);
});

test("when the analytics database is unavailable, the verdict still settles and is reused without redispatch", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const previousDirectory = process.env.PI_CODING_AGENT_DIR;
  const profile = await mkdtemp(join(tmpdir(), "omp-unavailable-analytics-"));
  process.env.PI_CODING_AGENT_DIR = profile;
  t.after(async () => {
    if (previousDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDirectory;
    await rm(profile, { recursive: true, force: true });
  });
  const directory = join(profile, "verifier", "timings", "rule-attempts");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await mkdir(join(directory, "rule-attempts.sqlite"));
  const request = await prepareRequest(fixture);
  const options = assessOptions(fixture.cwd, request);

  // Act
  const result = await assessSemanticRequest(options, (dispatch) => submitVerdict(dispatch, request.requestId));

  // Assert
  assert.equal(result.status, "PASS");
  assert.deepEqual(await assessSemanticRequest(options, () => assert.fail("verdict was redispatched")), result);
});

test("when a reviewer exits without a verdict, the same request can be retried", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const request = await prepareRequest(fixture);
  const options = assessOptions(fixture.cwd, request);

  // Act
  const empty = await assessSemanticRequest(options, () => {});
  const current = await readSemanticDiagnostics(options);
  const retry = await assessSemanticRequest(options, (dispatch) => submitVerdict(dispatch, request.requestId));

  // Assert
  assert.equal(empty.status, "ERROR");
  assert.match(empty.summary, /exited without settling/);
  assert.equal(current.status, "PENDING");
  assert.equal(retry.status, "PASS");
});

test("when a reviewer is interrupted after staging a pass, only a successful retry settles the request", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const request = await prepareRequest(fixture);
  const options = assessOptions(fixture.cwd, request);

  let staged;

  // Act
  const interrupted = await assessSemanticRequest(options, (dispatch) => {
    staged = submitVerdict(dispatch, request.requestId);
    throw new Error("reviewer cancelled mid-run");
  });
  const current = await readSemanticDiagnostics(options);
  const retry = await assessSemanticRequest(options, (dispatch) => {
    submitVerdict(dispatch, request.requestId, "The retry observed the value is two.");
  });

  // Assert
  assert.equal(staged.status, "PASS");
  assert.equal(interrupted.status, "ERROR");
  assert.equal(interrupted.evidence, undefined);
  assert.match(interrupted.nextCheck, /retry the exact current request/);
  assert.equal(current.status, "PENDING");
  assert.equal(current.pickup, "unconfirmed");
  assert.equal(retry.status, "PASS");
  assert.equal(retry.summary, "The retry observed the value is two.");
});

test("when the reviewer submits ERROR and exits normally, the exact request retains that reported outcome", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const request = await prepareRequest(fixture);
  const options = assessOptions(fixture.cwd, request);
  const assessment = {
    requestId: request.requestId,
    status: "ERROR",
    summary: "Evidence capture could not finish.",
    rationale: "The capture command stopped before returning available source.",
  };

  const mockReviewerRedispatch = t.mock.fn();
  let candidate;

  // Act
  const result = await assessSemanticRequest(options, ({ cwd, leaseOwner, requestPath }) => {
    candidate = spawnSync(
      process.execPath,
      [CLI, "evaluate", requestPath, "--assessment", JSON.stringify(assessment)],
      { cwd, encoding: "utf8", env: { ...process.env, OMP_VERIFIER_ASSESSMENT_OWNER: leaseOwner } },
    );
  });
  const retained = await assessSemanticRequest(options, mockReviewerRedispatch);
  const diagnostics = await readSemanticDiagnostics(options);

  // Assert
  assert.equal(candidate.status, 1, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout)[0].status, "ERROR");
  assert.equal(mockReviewerRedispatch.mock.callCount(), 0);
  assert.equal(result.status, "ERROR");
  assert.equal(result.summary, assessment.summary);
  assert.deepEqual(retained, result);
  assert.equal(diagnostics.status, "ERROR");
  assert.match(diagnostics.nextAction, /prepare fresh verification/);
});

test("when the checkout does not own the request or its captured source changes, dispatch is blocked", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const otherCheckout = await makeFixture(t);
  const request = await prepareRequest(fixture);
  const dispatch = t.mock.fn();
  await writeFile(join(fixture.cwd, FILE), "export const value = -2;\n");

  // Act
  const wrongCheckout = await assessSemanticRequest(assessOptions(otherCheckout.cwd, request), dispatch);
  const stale = await assessSemanticRequest(assessOptions(fixture.cwd, request), dispatch);

  // Assert
  assert.equal(wrongCheckout.status, "BLOCKED");
  assert.match(wrongCheckout.evidence, /outside this project's private semantic request cache/);
  assert.equal(stale.status, "BLOCKED");
  assert.match(stale.evidence, /captured source or project context changed/);
  assert.equal(dispatch.mock.callCount(), 0);
});

test("when a replacement arrives during dispatch, the predecessor is superseded and its lease cannot settle the replacement", async (t) => {
  // Arrange
  const fixture = await makeFixture(t);
  const request = await prepareRequest(fixture);
  let replacement;

  // Act
  const obsolete = await assessSemanticRequest(assessOptions(fixture.cwd, request), async (dispatch) => {
    replacement = await prepareRequest(fixture);
    const attempted = submitVerdict({ ...dispatch, requestPath: replacement.path }, replacement.requestId);

    assert.equal(attempted.status, "BLOCKED");
    assert.match(attempted.evidence, /does not hold this exact request/);
  });

  // Assert
  const current = await readSemanticDiagnostics(assessOptions(fixture.cwd, replacement));
  assert.equal(obsolete.status, "SUPERSEDED");
  assert.equal(obsolete.evaluation.requestId, request.requestId);
  assert.equal(obsolete.evaluation.supersededBy, replacement.requestId);
  assert.equal(current.status, "PENDING");
});

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function prepareDelivery(t, { cumulative = false, launchScript = false } = {}) {
  const fixture = await makeFixture(t);
  const { cwd, packageDirectory } = fixture;
  await writeFile(join(cwd, FILE), "export const value = -1;\n");
  if (cumulative) {
    await writeFile(
      join(cwd, "support.js"),
      "// first evidence\nexport const upper = 3;\n// second evidence\nexport const lower = 0;\n",
    );
    for (const file of ["README.md", "AGENTS.md", "WATCHDOG.md"]) {
      await writeFile(join(cwd, file), "Stable project guidance.\n".repeat(550));
    }
  }
  if (launchScript) await writeFile(join(cwd, "package.json"), '{"scripts":{"start":"node old.js"}}\n');
  git(cwd, "init", "--quiet");
  git(cwd, "add", ".");
  git(
    cwd,
    "-c",
    "user.name=Verifier Tests",
    "-c",
    "user.email=tests@example.invalid",
    "commit",
    "--quiet",
    "-m",
    "baseline",
  );
  const baseCommit = git(cwd, "rev-parse", "HEAD");
  if (launchScript) await writeFile(join(cwd, "package.json"), '{"scripts":{"start":"node value.js"}}\n');
  await writeFile(join(cwd, FILE), `${SOURCE}\n`);
  git(
    cwd,
    "-c",
    "user.name=Verifier Tests",
    "-c",
    "user.email=tests@example.invalid",
    "commit",
    "--quiet",
    "-am",
    "correct value",
  );
  git(cwd, "remote", "add", "origin", "https://github.com/upstream/project.git");
  const headCommit = git(cwd, "rev-parse", "HEAD");
  const delivery = await captureDeliveryScope({
    repositoryRoot: cwd,
    baseRef: baseCommit,
    reviewScope: cumulative ? "final" : "commit",
  });
  const tipReviewTarget = { url: PULL_REQUEST, targetBranch: "main", baseCommit, headCommit };
  const request = await prepareRequest(fixture, { packageDirectory, delivery, tipReviewTarget });

  const tools = join(cwd, "tools");
  await mkdir(tools);
  await writeFile(
    join(tools, "gh"),
    '#!/bin/sh\n[ "$*" = "api --hostname github.com repos/upstream/project/pulls/42" ] || exit 1\ncat "$0.json"\n',
    { mode: 0o700 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = [tools, previousPath].join(delimiter);
  t.after(() => {
    process.env.PATH = previousPath;
  });
  async function setPullRequest(state) {
    await writeFile(
      join(tools, "gh.json"),
      JSON.stringify({
        number: 42,
        html_url: PULL_REQUEST,
        state,
        base: { ref: "main", sha: baseCommit, repo: { full_name: "upstream/project" } },
        head: { sha: headCommit },
      }),
    );
  }
  return { options: assessOptions(cwd, request), request, setPullRequest };
}

function readReviewPacket({ cwd, leaseOwner, requestPath: initialPath }, path, ...options) {
  function readPage(requestPath, ...flags) {
    return execFileSync(process.execPath, [CLI, "review", requestPath, "--reporter", "text", ...flags], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        OMP_VERIFIER_ASSESSMENT_OWNER: leaseOwner,
        OMP_VERIFIER_ONE_SHOT_REQUEST: initialPath,
      },
    });
  }

  const firstPage = readPage(path, ...options);
  const [, count] = /^Page index: 0 of (\d+)/m.exec(firstPage);
  const [, latestPath] = /^Request path: (.+)$/m.exec(firstPage);
  let contents = "";
  for (let index = 0; index < Number(count); index += 1) {
    const output = index === 0 ? firstPage : readPage(latestPath, "--page", String(index));
    contents += output.split("JSON fragment:\n")[1].split("\nNext page index:")[0].replaceAll("\\\n", "");
  }

  const [{ reviewRequest }] = JSON.parse(contents);
  return { request: reviewRequest, pages: Number(count), bytes: Buffer.byteLength(contents) };
}

test("when a final assessment needs a public dependency, only the admitted successor reaches the reviewer", async (t) => {
  // Arrange
  const { options, request, setPullRequest } = await prepareDelivery(t, { cumulative: true });
  await setPullRequest("open");
  const url = `https://raw.githubusercontent.com/example/library/${request.scope.automatic.delivery.baseCommit}/limits.js`;
  const externalContextPaths = [`${url}#L2-L2`];
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  const dispatch = t.mock.fn();

  // Act
  const missing = await assessSemanticRequest({ ...options, externalContextPaths }, dispatch);

  // Assert
  assert.equal(missing.status, "BLOCKED");
  assert.ok(missing.evidence.includes(externalContextPaths[0]));
  assert.match(missing.evidence, /404/);
  assert.equal(dispatch.mock.callCount(), 0);
  assert.equal((await readSemanticDiagnostics(options)).currentId, request.requestId);

  // Act
  fetch.mock.mockImplementation(async () => new Response("// limits\nexport const minimum = 0;\n"));
  const result = await assessSemanticRequest({ ...options, externalContextPaths }, async (worker) => {
    const { request: admitted } = readReviewPacket(worker, worker.requestPath);
    assert.notEqual(admitted.requestId, request.requestId);
    assert.match(JSON.stringify(admitted.context.externalContext[0].content), /export const minimum = 0;/);
    assert.equal(worker.reviewTarget.url, PULL_REQUEST);
    submitVerdict(worker, admitted.requestId);
  });

  // Assert
  assert.equal(result.status, "PASS", result.evidence);
  assert.deepEqual(result.scope.lineRanges, request.scope.automatic.delivery.lineRanges);
  assert.equal(result.evaluation.requestId, (await readSemanticDiagnostics(options)).currentId);
});

test("when a reviewer follows a launch script and unchanged source, only the original file is reviewed", async (t) => {
  // Arrange
  const { options, request, setPullRequest } = await prepareDelivery(t, { cumulative: true, launchScript: true });
  await setPullRequest("open");

  // Act
  const result = await assessSemanticRequest(options, async (dispatch) => {
    readReviewPacket(dispatch, request.path);
    function locate(literal) {
      const output = execFileSync(process.execPath, [CLI, "review", request.path, "--find-support", literal], {
        cwd: dispatch.cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          OMP_VERIFIER_ASSESSMENT_OWNER: dispatch.leaseOwner,
          OMP_VERIFIER_ONE_SHOT_REQUEST: request.path,
        },
      });
      return JSON.parse(output)[0].locations;
    }
    const [script] = locate("node value.js");
    const [implementation] = locate("const lower");
    const selector = `${implementation.path}#L${implementation.line}-L${implementation.line}`;
    const { request: renewed } = readReviewPacket(
      dispatch,
      request.path,
      "--context",
      script.path,
      "--supporting-range",
      selector,
    );

    // Assert
    assert.deepEqual(implementation, { path: "support.js", line: 4 });
    const records = JSON.stringify(renewed.context.targetedContext);
    assert.match(records, /node old\.js/);
    assert.match(records, /node value\.js/);
    assert.match(records, /const lower = 0/);
    const verdict = submitVerdict(
      { ...dispatch, initialPath: request.path, requestPath: renewed.path },
      renewed.requestId,
    );
    assert.equal(verdict.status, "PASS", verdict.evidence);
  });

  // Assert
  assert.equal(result.status, "PASS", result.evidence);
  assert.deepEqual(result.scope.changedPaths, [FILE]);
});

test("when the same reviewer reads two supporting renewals, only the latest complete evidence can settle", async (t) => {
  // Arrange
  const { options, request, setPullRequest } = await prepareDelivery(t, { cumulative: true });
  await setPullRequest("open");
  const firstRange = "support.js#L1-L2";
  const secondRange = "support.js#L3-L4";
  let latestRequest;

  // Act
  const result = await assessSemanticRequest(options, async (dispatch) => {
    const initial = readReviewPacket(dispatch, request.path);
    const added = readReviewPacket(dispatch, request.path, "--supporting-range", firstRange);
    const replaced = readReviewPacket(
      dispatch,
      added.request.path,
      "--remove-context",
      firstRange,
      "--supporting-range",
      secondRange,
    );
    latestRequest = replaced.request;

    // Assert
    assert.equal(added.request.retainedEvidence.requestId, request.requestId);
    assert.ok(added.request.retainedEvidence.unchanged.includes("standard"));
    assert.ok(added.request.retainedEvidence.unchangedContext.includes("projectGuidance"));
    assert.match(JSON.stringify(added.request.context), /first evidence/);
    assert.equal(replaced.request.retainedEvidence.requestId, added.request.requestId);
    assert.match(JSON.stringify(replaced.request.context), /second evidence/);
    assert.doesNotMatch(JSON.stringify(replaced.request.context), /first evidence/);
    assert.ok(added.pages < initial.pages && replaced.pages < initial.pages);
    assert.ok(added.bytes + replaced.bytes < initial.bytes);
    assert.equal(submitVerdict(dispatch, request.requestId).status, "BLOCKED");
    const concurrent = await assessSemanticRequest(assessOptions(options.cwd, latestRequest), () =>
      assert.fail("successor was already owned"),
    );
    assert.equal(concurrent.status, "PENDING");
    assert.throws(() => readReviewPacket({ ...dispatch, leaseOwner: "wrong-owner" }, latestRequest.path), {
      status: 2,
    });
    const candidate = submitVerdict(
      { ...dispatch, initialPath: request.path, requestPath: latestRequest.path },
      latestRequest.requestId,
    );
    assert.equal(candidate.status, "PASS", candidate.evidence);
  });

  // Assert
  assert.equal(result.status, "PASS", result.evidence ?? result.summary);
  assert.equal(result.evaluation.requestId, latestRequest.requestId);
});

test("when a worker has no complete page receipt, renewal delivers the full packet", async (t) => {
  // Arrange
  const { options, request, setPullRequest } = await prepareDelivery(t, { cumulative: true });
  await setPullRequest("open");
  let renewedRequest;

  // Act
  const result = await assessSemanticRequest(options, (dispatch) => {
    const packet = readReviewPacket(dispatch, request.path, "--supporting-range", "support.js#L1-L2");
    renewedRequest = packet.request;
    const verdict = submitVerdict({ ...dispatch, requestPath: renewedRequest.path }, renewedRequest.requestId);
    assert.equal(verdict.status, "PASS", verdict.evidence);
  });

  // Assert
  assert.equal(result.status, "PASS", result.evidence ?? result.summary);
  assert.equal(renewedRequest.retainedEvidence, undefined);
  assert.equal(renewedRequest.standard.gold, "Exported values must be nonnegative.");
  assert.ok(renewedRequest.context.projectGuidance.length > 0);
});

test("when the requested delivery target differs or the pull request is closed, dispatch is blocked", async (t) => {
  // Arrange
  const { options, setPullRequest } = await prepareDelivery(t);
  const dispatch = t.mock.fn();
  await setPullRequest("closed");

  // Act
  const wrongTarget = await assessSemanticRequest({ ...options, targetBranch: "other" }, dispatch);
  const closed = await assessSemanticRequest(options, dispatch);

  // Assert
  assert.equal(wrongTarget.status, "BLOCKED");
  assert.match(wrongTarget.evidence, /do not match the request's captured delivery target/);
  assert.equal(closed.status, "BLOCKED");
  assert.match(closed.evidence, /no longer open/);
  assert.equal(dispatch.mock.callCount(), 0);
});

test("when a pull request closes after a candidate verdict, the request stays pending without an accepted result", async (t) => {
  // Arrange
  const { options, request, setPullRequest } = await prepareDelivery(t);
  await setPullRequest("open");

  // Act
  const result = await assessSemanticRequest(options, async (dispatch) => {
    const ordinary = await completeSemanticEvaluation({
      cwd: options.cwd,
      requestPath: request.path,
      assessment: {
        requestId: request.requestId,
        status: "BLOCKED",
        summary: "A separate automatic worker would fail this review.",
      },
    });
    assert.equal(ordinary.status, "PENDING");
    const candidate = submitVerdict(dispatch, request.requestId);
    assert.equal(candidate.status, "PASS");
    assert.equal(dispatch.reviewTarget.url, PULL_REQUEST);
    assert.equal(dispatch.reviewTarget.targetBranch, "main");
    await setPullRequest("closed");
  });

  // Assert
  const current = await readSemanticDiagnostics(options);
  assert.equal(result.status, "BLOCKED");
  assert.match(result.evidence, /no longer open/);
  assert.equal(current.status, "PENDING");
  assert.equal(current.settlement, null);
});
