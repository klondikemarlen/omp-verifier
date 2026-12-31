import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readSemanticDiagnostics } from "#root/omp-plugin/semantic-diagnostics.js";
import {
  completeSemanticEvaluation,
  prepareSemanticEvaluation,
  readSemanticEvaluation,
} from "#root/omp-plugin/semantic-evaluations.js";
import { discoverVerificationChecks } from "#root/omp-plugin/verification-catalog.js";

import { assessSemanticRequest } from "#root/omp-plugin/manual-assessment.js";

const VALUE_CHECK_MANIFEST = {
  name: "publisher",
  version: "1.0.0",
  omp: {
    extensions: ["./index.js"],
    verifications: [
      {
        id: "publisher:nonnegative",
        mode: "agentic",
        label: "Nonnegative Values",
        description: "Check exported values against the lower bound.",
        contract: "./contract.json",
      },
    ],
  },
};
const NONNEGATIVE_CONTRACT = {
  version: 1,
  standardId: "publisher:nonnegative",
  source: "./standard.md",
  gold: "Exported values must be nonnegative.",
  requiredContext: ["changed-code"],
  rubric: [
    {
      id: "minimum",
      question: "Is the exported value at least zero?",
    },
  ],
};
const VALUE_REVIEW = {
  status: "PASS",
  summary: "The exported value is nonnegative.",
  rationale: "The only exported value is zero, which meets the lower bound.",
  citations: [
    {
      path: "value.js",
      line: 1,
      quote: "export const value = 0;",
    },
  ],
};

async function commitBaseline(t, files) {
  const cwd = await mkdtemp(join(tmpdir(), "omp-checkpoint-handoff-"));
  t.after(() =>
    rm(cwd, {
      recursive: true,
      force: true,
    }),
  );
  for (const [name, contents] of Object.entries(files)) {
    const path = join(cwd, name);
    await mkdir(dirname(path), {
      recursive: true,
    });
    await writeFile(path, contents);
  }

  const options = {
    cwd,
  };
  execFileSync("git", ["init", "--quiet"], options);
  execFileSync("git", ["add", "."], options);
  execFileSync(
    "git",
    ["-c", "user.name=Verifier Tests", "-c", "user.email=tests@example.invalid", "commit", "--quiet", "-m", "baseline"],
    options,
  );
  return cwd;
}

async function installedCheck(cwd, id) {
  const { checks } = await discoverVerificationChecks({
    packageDirectory: join(cwd, "plugins"),
  });
  return checks.find((check) => check.id === id);
}

test("when an explicit reviewer takes over a saved checkpoint, only that reviewer can settle it", async (t) => {
  // Arrange
  const cwd = await commitBaseline(t, {
    "plugins/publisher/package.json": JSON.stringify(VALUE_CHECK_MANIFEST),
    "plugins/publisher/contract.json": JSON.stringify(NONNEGATIVE_CONTRACT),
    "plugins/publisher/standard.md": "Values must be nonnegative.\n",
    "value.js": "export const value = 0;\n",
  });
  const initial = await prepareSemanticEvaluation({
    cwd,
    check: await installedCheck(cwd, "publisher:nonnegative"),
    changedPaths: ["value.js"],
  });
  const batch = await readSemanticEvaluation({
    cwd,
    requestPath: initial.reviewRequest.path,
    continuation: true,
  });
  const { requestId, path: requestPath } = batch.reviewRequest;
  await completeSemanticEvaluation({
    cwd,
    requestPath,
    assessment: {
      ...VALUE_REVIEW,
      requestId,
      batchIndex: 0,
      crossBatchNotes: "This batch covers the only exported value.",
    },
  });
  const aggregateAssessment = {
    ...VALUE_REVIEW,
    requestId,
    coveredBatches: [0],
  };
  const cli = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));
  const model = "provider/selected:low";

  // Act
  const result = await assessSemanticRequest({ cwd, requestPath, model }, async (worker) => {
    assert.equal(worker.model, model);
    const outsideAssessment = await completeSemanticEvaluation({
      cwd,
      requestPath,
      assessment: { ...aggregateAssessment, summary: "This reviewer does not hold the lease." },
    });
    assert.equal(outsideAssessment.status, "PENDING");
    const options = {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        OMP_VERIFIER_ONE_SHOT_REQUEST: worker.requestPath,
        OMP_VERIFIER_ASSESSMENT_OWNER: worker.leaseOwner,
      },
    };
    execFileSync(process.execPath, [cli, "review", requestPath, "--batch", "0", "--reporter", "text"], options);
    execFileSync(process.execPath, [cli, "review", requestPath, "--resume", "--reporter", "text"], options);
    execFileSync(process.execPath, [cli, "evaluate", requestPath, "--assessment", "-"], {
      ...options,
      input: JSON.stringify(aggregateAssessment),
    });
    assert.equal((await readSemanticDiagnostics({ cwd, requestPath })).status, "PENDING");
  });

  // Assert
  const diagnostics = await readSemanticDiagnostics({ cwd, requestPath });
  assert.equal(result.status, "PASS", result.evidence);
  assert.equal(result.evaluation.requestId, requestId);
  assert.equal(result.summary, aggregateAssessment.summary);
  assert.equal(diagnostics.status, "PASS");
  assert.equal(diagnostics.modelSource, "explicit");
  assert.equal(diagnostics.progress.completedBatches, 1);
});
