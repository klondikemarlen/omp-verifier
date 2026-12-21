import { InvalidArgumentError, Option } from "commander";

import { writeResults } from "#root/bin/cli-output.js";
import { assessSemanticRequest } from "#root/omp-plugin/manual-assessment.js";
import { isOneShotModelSelector } from "#root/omp-plugin/one-shot-reviewer-process.js";
import { selectedRequestPath } from "#root/omp-plugin/semantic-request-store.js";

export function addAssessmentOptions(command, { required = false } = {}) {
  const model = new Option(
    "--model <selector>",
    "use an exact provider/model or 'advisor' for OMP's configured advisor role",
  ).argParser((value) => {
    if (value !== "advisor" && !isOneShotModelSelector(value)) {
      throw new InvalidArgumentError("Use an exact provider/model or 'advisor', not a pattern or fallback list");
    }
    return value;
  });
  return command
    .addOption(model.makeOptionMandatory(required))
    .option(
      "--handoff <text>",
      "task scope and authorized runtime proof for the reviewer; requires --model",
      (value) => {
        if (Buffer.byteLength(value) > 8192) throw new InvalidArgumentError("Handoff exceeds 8192 bytes");
        return value;
      },
    );
}

export function assessRequest(requestPath, options, onDispatch) {
  return assessSemanticRequest({
    cwd: options.cwd ?? process.cwd(),
    requestPath,
    model: options.model,
    handoff: options.handoff,
    onDispatch,
    pullRequest: options.pullRequest ?? options.githubPr,
    targetBranch: options.targetBranch,
  });
}

export async function reportSelectedChecks(results, options, progress) {
  if (!options.model) return writeResults(results, options);

  // Run reviewers serially. Selection and deterministic results remain unchanged.
  let waiting = 0;
  if (progress) {
    for (const result of results) {
      if (result.reviewRequest?.path) waiting++;
    }
  }
  for (const [index, result] of results.entries()) {
    let requestPath = result.reviewRequest?.path;
    if (!requestPath && result.evaluation?.mode === "agentic" && result.evaluation.reused) {
      requestPath = await selectedRequestPath(options.cwd ?? process.cwd(), result.id, result.evaluation.requestId);
    }
    if (requestPath) {
      if (progress && result.reviewRequest?.path) waiting--;
      const assessed = progress
        ? await progress.assess(result.id, waiting, (onDispatch) => assessRequest(requestPath, options, onDispatch))
        : await assessRequest(requestPath, options);
      if (result.matches) assessed.matches = result.matches;
      if (result.evaluation?.reused && result.evaluation.requestId === assessed.evaluation?.requestId) {
        assessed.evaluation.reused = true;
      }
      results[index] = assessed;
    }
  }
  return reportOneShotResults(results, options);
}

export async function reportOneShotResults(results, options) {
  await writeResults(results, { ...options, inlineReviewPage: false });
  if (results.some((result) => result.status === "PENDING" || result.status === "SUPERSEDED")) {
    process.exitCode = 1;
  }
}
