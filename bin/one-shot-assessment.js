import { InvalidArgumentError, Option } from "commander";

import { writeResults } from "#root/bin/cli-output.js";
import { assessSemanticRequest } from "#root/omp-plugin/manual-assessment.js";
import { isOneShotModelSelector } from "#root/omp-plugin/one-shot-reviewer-process.js";
import { semanticExecutionError } from "#root/omp-plugin/semantic-request-errors.js";
import { selectedRequestPath } from "#root/omp-plugin/semantic-request-store.js";

export function addAssessmentOptions(command, { required = false } = {}) {
  const model = new Option(
    "--model <selector>",
    "use 'auto' for each rule's minimum role, 'advisor' for the advisor role, or an exact provider/model",
  ).argParser((value) => {
    if (value !== "auto" && value !== "advisor" && !isOneShotModelSelector(value)) {
      throw new InvalidArgumentError(
        "Use 'auto', 'advisor' or an exact provider/model, not a pattern or fallback list",
      );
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
    externalContextPaths: options.externalContext,
    onDispatch,
    retainedOnly: options.retainedOnly,
    pullRequest: options.pullRequest ?? options.githubPr,
    targetBranch: options.targetBranch,
  });
}

export async function reportSelectedChecks(results, options, progress) {
  if (!options.model) return writeResults(results, options);

  const queue = [];
  for (const [index, result] of results.entries()) {
    if (result.reviewRequest?.path || (result.evaluation?.mode === "agentic" && result.evaluation.reused)) {
      queue.push(index);
    }
  }

  const cwd = options.cwd ?? process.cwd();
  let next = 0;
  let interrupted;
  function cancel(signal) {
    interrupted = signal;
  }

  async function worker() {
    while (!interrupted && next < queue.length) {
      const index = queue[next++];
      const result = results[index];
      const run = async (observe) => {
        let path = result.reviewRequest?.path;
        if (!path) {
          try {
            path = await selectedRequestPath(cwd, result.id, result.evaluation.requestId);
          } catch {
            return semanticExecutionError(
              result.id,
              "Could not locate the retained semantic request",
              "Restore access to the private request cache, then prepare fresh verification with the same scope.",
              result.evaluation.requestId,
            );
          }
        }

        return assessRequest(path, options, (readProgress) => {
          if (interrupted) throw new Error(`Review cancelled by ${interrupted}`);
          observe?.(readProgress);
        });
      };
      const assessed = progress
        ? await progress.assess(result.id, { waiting: () => queue.length - next, recheck: queue.length > 1 }, run)
        : await run();
      if (result.matches) assessed.matches = result.matches;
      if (result.evaluation?.reused && result.evaluation.requestId === assessed.evaluation?.requestId) {
        assessed.evaluation.reused = true;
      }
      results[index] = assessed;
    }
  }

  if (queue.length) {
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
    try {
      await Promise.all(Array.from({ length: Math.min(2, queue.length) }, worker));
      // A sibling may have outlived the head or evidence that an earlier PASS covered.
      if (queue.length > 1) {
        for (const index of queue) {
          const result = results[index];
          if (result.status !== "PASS") continue;
          const path = await selectedRequestPath(cwd, result.id, result.evaluation.requestId);
          const current = await assessRequest(path, { ...options, retainedOnly: true });
          if (current.status !== "PASS") {
            results[index] = current;
            progress?.withdrawPass(result.id, current);
          }
        }
      }
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  }
  if (interrupted) progress?.interrupted(interrupted);
  if (options.confirmResults && !interrupted) {
    results = await options.confirmResults(results);
  }
  await reportOneShotResults(results, options);
  if (interrupted) process.exitCode = 1;
}

export async function reportOneShotResults(results, options) {
  await writeResults(results, { ...options, inlineReviewPage: false });
  if (results.some((result) => result.status === "PENDING" || result.status === "SUPERSEDED")) {
    process.exitCode = 1;
  }
}
