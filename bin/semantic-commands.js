import { readFileSync } from "node:fs";
import { Option } from "commander";

import { addReportingOptions, parseWholeNumber } from "#root/bin/cli-options.js";
import { writeJson, writeResults } from "#root/bin/cli-output.js";
import { addAssessmentOptions, assessRequest, reportOneShotResults } from "#root/bin/one-shot-assessment.js";
import { addRequestOption, resolveVerificationInvocation } from "#root/bin/request-invocation.js";
import { formatSemanticDiagnostics } from "#root/omp-plugin/format-semantic-diagnostics.js";
import { resumeCheckpoint } from "#root/omp-plugin/checkpoint-handoff.js";
import { validateContextPathLimit } from "#root/omp-plugin/semantic-context.js";
import {
  completeSemanticEvaluation,
  InvalidSemanticRequestFilename,
  readSemanticDiagnostics,
  readSemanticEvaluation,
} from "#root/omp-plugin/semantic-evaluations.js";

export function registerSemanticCommands(program) {
  const requestArgument =
    process.env.OMP_VERIFIER_REQUEST_ID_ARGUMENT === "1"
      ? "Exact request ID in this checkout, or the full request file path"
      : "Full request file path";
  const review = program
    .command("review")
    .description("Read a semantic review request and recover supporting context")
    .argument("<request>", requestArgument)
    .option(
      "--context <path>",
      "Add source context: exact other changed path for commit/final hunks; manual audits may use #Lstart-Lend",
      appendContext,
      [],
    )
    .option(
      "--surrounding <side:path#Lline>",
      "Read up to three unchanged lines on either side of a selected present or deleted hunk line",
      appendContext,
      [],
    )
    .option(
      "--supporting-range <path#Lstart-Lend>",
      "Read an exact line range from a regular text file at the pinned delivery head (up to 8 ranges, 64 lines each)",
      appendContext,
      [],
    )
    .option(
      "--caller-context <path>",
      "Add caller source context (not for commit/final hunk reviews)",
      appendContext,
      [],
    )
    .option(
      "--external-context <path>",
      "Add pinned external source; commit and final reviews require public raw GitHub line ranges",
      appendContext,
      [],
    )
    .option("--remove-context <path>", "Remove a retained context selector", appendContext, [])
    .option("--max-context-paths <count>", "Context path limit from 30 to 256", parseWholeNumber)
    .option("--page <index>", "Zero-based text review page", parseWholeNumber)
    .option("--resume", "Read the first undelivered text page of the current review")
    .addOption(new Option("--continue", "Restart the complete review as bounded batches").conflicts("batch"))
    .option("--batch <index>", "Zero-based semantic batch", parseWholeNumber);
  addRequestOption(addReportingOptions(review));
  review.action(reviewRequest);

  const evaluate = program
    .command("evaluate")
    .description("Complete a semantic review using a structured assessment")
    .argument("<request>", requestArgument)
    .requiredOption("--assessment <json>", "Assessment JSON, or - to read stdin");
  addRequestOption(
    addReportingOptions(evaluate, {
      failuresOnly: true,
    }),
  );
  evaluate.action(evaluateRequest);

  const assess = program
    .command("assess")
    .description("Finish an exact semantic request in its owning checkout")
    .argument("<request>", requestArgument)
    .option("--pull-request <url>", "Intended GitHub PR or GitLab MR for a delivery review")
    .option("--target-branch <name>", "Expected target branch of that PR or MR");
  addAssessmentOptions(assess, { required: true });
  addRequestOption(addReportingOptions(assess, { failuresOnly: true }));
  assess.action(async (requestPath, options) => {
    const invocation = await resolveVerificationInvocation(options.request);
    const result = invocation.result ?? (await assessRequest(requestPath, options, invocation.waiver));
    await reportOneShotResults([result], options);
  });

  const handoff = program
    .command("resume-checkpoint")
    .description("Hand a checkpointed request to a fresh native verifier in its owning checkout")
    .argument("<request>", requestArgument)
    .option("--pull-request <url>", "Intended GitHub PR or GitLab MR URL for a delivery review")
    .option("--target-branch <name>", "Expected target branch of that PR or MR");
  addRequestOption(
    addReportingOptions(handoff, {
      failuresOnly: true,
    }),
  );
  handoff.action(resumeCheckpointRequest);

  const diagnostics = program
    .command("diagnostics")
    .description("Read privacy-safe semantic request diagnostics")
    .argument("<request>", requestArgument);
  addReportingOptions(diagnostics);
  diagnostics.action(showDiagnostics);
}

function appendContext(value, previous) {
  return [...previous, value];
}

async function reviewRequest(requestPath, options) {
  const pageIndex = options.page ?? 0;
  if (options.page !== undefined && options.reporter !== "text") {
    throw new Error("--page requires review --reporter text");
  }
  const hasContextOptions =
    options.context.length > 0 ||
    options.callerContext.length > 0 ||
    options.externalContext.length > 0 ||
    options.removeContext.length > 0 ||
    options.surrounding.length > 0 ||
    options.supportingRange.length > 0 ||
    options.maxContextPaths !== undefined;
  if (options.resume && options.reporter !== "text") {
    throw new Error("--resume requires review --reporter text");
  }
  if (
    options.resume &&
    (options.page !== undefined || options.batch !== undefined || options.continue || hasContextOptions)
  ) {
    throw new Error("--resume cannot be combined with --page, --batch, --continue, or context options");
  }
  if (pageIndex > 0 && hasContextOptions) {
    throw new Error(
      "Context recovery must start at page 0; read later pages from the renewed request without context options",
    );
  }
  if (options.continue && pageIndex !== 0) {
    throw new Error("--continue must start at page 0");
  }
  let maxContextPaths;
  if (options.maxContextPaths !== undefined) {
    maxContextPaths = validateContextPathLimit(options.maxContextPaths);
  }

  const invocation = await resolveVerificationInvocation(options.request);
  if (invocation.result) {
    await writeResults([invocation.result], options);
    return;
  }

  const cwd = process.cwd();
  const result = await readSemanticEvaluation({
    cwd,
    requestPath,
    contextPaths: options.context,
    surroundingPaths: options.surrounding,
    supportingRanges: options.supportingRange,
    callerContextPaths: options.callerContext,
    externalContextPaths: options.externalContext,
    removeContextPaths: options.removeContext,
    maxContextPaths,
    continuation: options.continue,
    batchIndex: options.batch,
    resume: options.resume,
    textPageIndex: options.reporter === "text" ? pageIndex : undefined,
    waiver: invocation.waiver,
  });
  await writeResults([result], {
    reporter: options.reporter,
    pageIndex,
    review: true,
  });
}

async function evaluateRequest(requestPath, options) {
  const invocation = await resolveVerificationInvocation(options.request);
  if (invocation.result) {
    await writeResults([invocation.result], options);
    return;
  }

  let assessmentText = options.assessment;
  if (assessmentText === "-") assessmentText = readFileSync(0, "utf8");
  const assessment = JSON.parse(assessmentText);
  const cwd = process.cwd();
  const result = await completeSemanticEvaluation({
    cwd,
    requestPath,
    assessment,
    waiver: invocation.waiver,
  });
  await writeResults([result], {
    reporter: options.reporter,
    failuresOnly: options.failuresOnly,
  });
}

async function resumeCheckpointRequest(requestPath, options) {
  const invocation = await resolveVerificationInvocation(options.request);
  const result =
    invocation.result ??
    (await resumeCheckpoint({
      cwd: process.cwd(),
      requestPath,
      pullRequest: options.pullRequest,
      targetBranch: options.targetBranch,
      waiver: invocation.waiver,
    }));
  await writeResults([result], {
    reporter: options.reporter,
    failuresOnly: options.failuresOnly,
    inlineReviewPage: false,
  });
}

async function showDiagnostics(requestPath, options) {
  const useTextReporter = options.reporter === "text";
  let diagnostics;
  try {
    const cwd = process.cwd();
    diagnostics = await readSemanticDiagnostics({
      cwd,
      requestPath,
      includeCheckLabel: useTextReporter,
    });
  } catch (error) {
    if (error instanceof InvalidSemanticRequestFilename) {
      throw error;
    }

    // Routine telemetry must not echo private paths or source-bearing errors.
    diagnostics = {
      status: "BLOCKED",
      reason: "diagnostics-unavailable",
    };
    process.exitCode = 1;
  }

  if (useTextReporter) {
    process.stdout.write(`${formatSemanticDiagnostics(diagnostics)}\n`);
  } else {
    writeJson(diagnostics);
  }
}
