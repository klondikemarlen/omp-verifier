import { InvalidArgumentError, Option } from "commander";

import { addReportingOptions, parseLintBudget, parseWholeNumber } from "#root/bin/cli-options.js";
import { writeJson, writeResults } from "#root/bin/cli-output.js";
import { addAssessmentOptions, reportSelectedChecks } from "#root/bin/one-shot-assessment.js";
import { addRequestOption, resolveVerificationInvocation } from "#root/bin/request-invocation.js";
import { formatRunTimings, formatVerificationInventory } from "#root/omp-plugin/reporters.js";
import { explainReviewWait, formatReviewWait } from "#root/omp-plugin/review-wait-report.js";
import { isVerificationRuleId } from "#root/omp-plugin/manual-run-arguments.js";
import { manualTierCommand, manualTiers, readManualTier } from "#root/omp-plugin/manual-tier.js";
import { verifyProjectLint } from "#root/omp-plugin/project-lint.js";
import { verifyResourceCloseout } from "#root/omp-plugin/resource-closeout.js";
import {
  publishVerificationFinding,
  timeVerificationCheck,
  timeVerificationRun,
  verificationCancellationSignal,
} from "#root/omp-plugin/run-timings.js";
import { withRunTarget } from "#root/omp-plugin/run-target.js";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import { formatRuleAttemptReport, readRuleAttemptReport } from "#root/omp-plugin/rule-attempt-report.js";
import { validateSourceByteLimit } from "#root/omp-plugin/semantic-context.js";
import { formatScopedFinding } from "#root/omp-plugin/verification-progress.js";
import { readTimingHistory } from "#root/omp-plugin/timing-history.js";
import { defaultPackageDirectory, discoverVerificationChecks } from "#root/omp-plugin/verification-catalog.js";
import { withVerificationRestart } from "#root/omp-plugin/verification-restart.js";
import {
  automaticTiers,
  modelReviewConsent,
  projectToolsConsent,
  verifierModeCommand,
} from "#root/omp-plugin/verifier-mode.js";
import { waivedVerificationResult } from "#root/omp-plugin/waived-verification-result.js";
import {
  runAutomaticVerificationForPaths,
  runCurrentAutomaticVerification,
  runInstalledVerificationChecks,
} from "#root/omp-plugin/verifications.js";

const freshDescription = "discard saved work from an interrupted matching run";

export function registerVerificationCommands(program) {
  const checks = program.command("checks").description("List installed verification checks without executing them");
  addReportingOptions(checks).action(listChecks);

  const timings = program
    .command("timings")
    .description("Show recent run and check durations for this working directory");
  timings.option("--limit <runs>", "number of recent runs to display (1–50)", parseWholeNumber, 10);
  timings.addOption(
    new Option(
      "--explain <run-id|head>",
      "explain retained review waits for an exact run ID or full commit SHA",
    ).conflicts("limit"),
  );
  timings.addOption(
    new Option("--rules", "summarize retained one-shot attempts and observed token usage by rule").conflicts([
      "limit",
      "explain",
    ]),
  );
  addReportingOptions(timings).action(showTimings);

  program
    .command("mode [value]")
    .description("Show or set the shared verifier mode")
    .option(projectToolsConsent, "allow Automatic to run project-local tooling in all eligible Git checkouts")
    .addOption(new Option("--tier <tier>", "select the tier for automatic edits").choices(automaticTiers))
    .option(modelReviewConsent, "allow Automatic Balanced to send bounded source evidence to the OMP smol model")
    .action(async (value, { allowProjectTools, tier, allowModelReview }) => {
      const args = value === undefined ? [] : [value];
      if (allowProjectTools) args.push(projectToolsConsent);
      if (tier !== undefined) args.push("--tier", tier);
      if (allowModelReview) args.push(modelReviewConsent);
      process.stdout.write(`${await verifierModeCommand(args)}\n`);
    });

  program
    .command("tier [value]")
    .description("Show or set the local profile’s manual verification tier (default: balanced)")
    .action(async (value) => {
      process.stdout.write(`${await manualTierCommand(value === undefined ? [] : [value])}\n`);
    });

  const run = program
    .command("run [target...]")
    .usage("[latest|hash|file] [options]")
    .description("Verify worktree changes, the latest commit, an exact commit hash, or one file")
    .option("--rule <provider:id>", "select one verification rule for the target", parseRunRule)
    .addHelpText("after", "\nWithout a target, verify draft changes if present, otherwise the latest commit.");
  addManualVerificationOptions(run).action(runChecks);

  const verify = program
    .command("verify [check-id...]")
    .description("Verify draft changes or the latest commit, or explicitly run named checks");
  addManualVerificationOptions(verify).action(verifyChecks);

  const lint = program
    .command("lint <changed-path...>")
    .description("Run existing project lint tooling with an explicit time budget")
    .option("--fresh", freshDescription)
    .requiredOption("--budget-ms <milliseconds>", "execution budget (1–600000)", parseLintBudget);
  addRequestOption(lint);
  addReportingOptions(lint, {
    failuresOnly: true,
  }).action(lintPaths);

  const base = new Option("--base <ref>", "actual delivery base for changed-path selection").conflicts("worktree");
  const automatic = program
    .command("automatic [changed-path...]")
    .description("Select checks for changed paths, the current worktree, or declared closeout")
    .option(
      "--fresh",
      "discard interrupted work and request a new assessment without reusing a completed verdict; keep the selected delivery scope",
    )
    .option("--progress", "report coordinator and check progress to stderr even when piped")
    .option("--worktree", "inspect current worktree changes instead of supplied paths")
    .addOption(base)
    .option("--github-pr <url>", "identify the GitHub PR for routine tip scope or prior test evidence")
    .addOption(new Option("--pull-request <url>", "confirm the PR or MR for one-shot assessment").conflicts("githubPr"))
    .option("--target-branch <name>", "identify the exact GitHub PR target for tip scope or prior test evidence")
    .option("--final-review", "review cumulative PR hunks instead of just the tip commit; requires --base")
    .option("--whole-file <path...>", "include unchanged lines in these selected PR files for cleanup; requires --base")
    .option("--full", "select all applicable checks without widening the source scope; requires --request")
    .option(
      "--lint-budget-ms <milliseconds>",
      "shared project lint budget (1–600000); requires --full",
      parseLintBudget,
    )
    .option("--closeout <receipt.json>", "also verify declared final resource dispositions")
    .option("--max-source-bytes <bytes>", "source capture budget (16000–256000)", parseSourceByteLimit);
  addAssessmentOptions(automatic);
  addRequestOption(automatic);
  addReportingOptions(automatic, {
    failuresOnly: true,
  }).action(verifyAutomatic);
}

function addManualVerificationOptions(command) {
  command
    .option("--worktree", "check worktree changes rather than selecting a commit")
    .addOption(new Option("--tier <tier>", "override the manual verification tier for this run").choices(manualTiers))
    .option("--fresh", freshDescription)
    .option("--max-source-bytes <bytes>", "source capture budget (16000–256000)", parseSourceByteLimit);
  addAssessmentOptions(command);
  addRequestOption(command);
  return addReportingOptions(command, { failuresOnly: true });
}

function parseRunRule(value, previous) {
  if (previous !== undefined) throw new InvalidArgumentError("Specify --rule only once");
  if (!isVerificationRuleId(value)) throw new InvalidArgumentError("Use --rule=provider:id with lowercase identifiers");
  return value;
}

async function showTimings(options) {
  if (options.rules) {
    const report = await readRuleAttemptReport(process.cwd());
    if (options.reporter === "text") process.stdout.write(`${formatRuleAttemptReport(report)}\n`);
    else writeJson(report);
    return;
  }

  if (options.explain !== undefined) {
    const report = await explainReviewWait(process.cwd(), options.explain);
    if (options.reporter === "text") {
      process.stdout.write(`${formatReviewWait(report)}\n`);
    } else {
      writeJson(report);
    }
    return;
  }

  if (options.limit < 1 || options.limit > 50) {
    throw new InvalidArgumentError("Timing history limit must be between 1 and 50 runs");
  }
  const runs = await readTimingHistory(process.cwd(), options.limit);
  if (options.reporter === "text") {
    process.stdout.write(`${formatRunTimings(runs, runtimePaths().launcher)}\n`);
  } else {
    writeJson(runs);
  }
}

function parseSourceByteLimit(value) {
  const limit = parseWholeNumber(value);
  return validateSourceByteLimit(limit);
}

async function listChecks(options) {
  const { checks, blockedResults } = await discoverVerificationChecks();
  const inventory = {
    checks: checks.map(({ id, label, description, cost, recommendedUse, pathTriggers, mode }) => ({
      id,
      label,
      description,
      ...(cost && { cost }),
      ...(recommendedUse && { recommendedUse }),
      ...(pathTriggers ? { pathTriggers } : {}),
      ...(mode === "agentic" ? { mode } : {}),
    })),
    blockedResults,
  };
  let output;
  if (options.reporter === "text") output = formatVerificationInventory(inventory);
  else output = JSON.stringify(inventory);
  process.stdout.write(`${output}\n`);
  process.exitCode = blockedResults.length > 0 ? 1 : 0;
}

function runRestartableCommand(command, scope, options, execute, progress) {
  const cwd = process.cwd();
  const run = () => {
    if (scope.waiver) return execute();

    return withVerificationRestart(
      {
        cwd,
        command,
        scope,
        fresh: options.fresh,
        packageDirectory: defaultPackageDirectory(),
        signal: verificationCancellationSignal(),
      },
      execute,
    );
  };
  return timeVerificationRun(cwd, command, run, progress);
}

function runChecks(selectors, options) {
  // Existing /verifier run invocations can still name one or more checks positionally.
  if (selectors.length > 0 && selectors.every(isVerificationRuleId)) {
    if (options.rule !== undefined) throw new Error("Use positional check IDs or --rule, not both");
    return verifyChecks(selectors, options);
  }

  if (selectors.length > 1) throw new Error("Run accepts one target: latest, a commit hash, or a quoted file path");
  const [target] = selectors;
  if (target === "") throw new Error("Run target cannot be empty");
  if (target !== undefined && options.worktree) throw new Error("--worktree cannot be combined with a run target");

  const ids = options.rule ? [options.rule] : [];
  return reportManualVerification(ids, options, { targeted: true, target, allApplicable: true });
}

function verifyChecks(ids, options) {
  const targeted = ids.length === 0 && !options.worktree;
  return reportManualVerification(ids, options, { targeted });
}

async function reportManualVerification(ids, options, { targeted, target, allApplicable }) {
  const startedAt = performance.now();
  if (options.handoff && !options.model) throw new Error("--handoff requires --model");
  const tier = options.tier ?? (await readManualTier());
  if (tier === "budget" && options.model) throw new Error("Budget verification cannot use --model");
  if (tier === "balanced") {
    if (ids.length > 1) throw new Error("Balanced verification accepts at most one named check");
    if (ids.length === 0 && options.model && !allApplicable) {
      throw new Error("Balanced verification requires a named check with --model");
    }
  }

  const maxSourceBytes = options.maxSourceBytes ?? (tier === "quality" ? 64_000 : undefined);

  const onDemandReport = options.reporter === "text" ? { tier, startedAt, labels: new Map() } : undefined;
  const reportOptions = onDemandReport ? { ...options, onDemandReport } : options;
  let gateId;
  if (ids.length === 1) gateId = ids[0];
  const { result, waiver } = await resolveVerificationInvocation(options.request, gateId);
  if (result) {
    await writeResults([result], reportOptions);
    return;
  }

  async function execute(cwd, resolvedTarget) {
    const selection = {
      targeted,
      target: resolvedTarget,
      ids,
      worktreeOnly: options.worktree,
      tier,
      allApplicable,
      model: options.model,
      maxSourceBytes,
      waiver,
    };
    const scope = { ...selection, request: options.request };
    const results = await runRestartableCommand("verify", scope, options, () =>
      runInstalledVerificationChecks({
        cwd,
        ...selection,
        reportLabels: onDemandReport?.labels,
        fresh: options.fresh,
      }),
    );
    await reportSelectedChecks(results, { ...reportOptions, cwd }, waiver);
  }

  if (targeted) return withRunTarget(process.cwd(), target, execute);

  return execute(process.cwd());
}

async function lintPaths(paths, options) {
  const { result } = await resolveVerificationInvocation(options.request, "verifier:project-lint");
  if (result) {
    await writeResults([result], options);
    return;
  }

  const cwd = process.cwd();
  const scope = {
    paths,
    budgetMs: options.budgetMs,
  };
  const results = await runRestartableCommand("lint", scope, options, () => lintResults(cwd, paths, options.budgetMs));
  await writeResults(results, options);
}

async function lintResults(cwd, paths, budgetMs) {
  const result = await timeVerificationCheck(
    "verifier:project-lint",
    () =>
      verifyProjectLint({
        cwd,
        changedPaths: paths,
        budgetMs,
      }),
    budgetMs,
  );
  const results = [];
  if (result.status !== "N/A") {
    results.push({
      id: "verifier:project-lint",
      ...result,
    });
  }
  return results;
}

async function verifyAutomatic(paths, options) {
  if (options.handoff && !options.model) throw new Error("--handoff requires --model");
  if (options.pullRequest && !options.model) throw new Error("--pull-request requires --model");
  if (options.full && options.request === undefined) throw new Error("--full requires --request");
  if (options.lintBudgetMs !== undefined && !options.full) {
    throw new Error("--lint-budget-ms requires --full");
  }

  if (options.worktree && paths.length > 0) throw new Error("--worktree cannot be combined with changed paths");
  if (options.wholeFile && options.base === undefined) {
    throw new Error("--whole-file requires --base and exact paths in the PR");
  }
  if (options.finalReview && options.base === undefined) throw new Error("--final-review requires --base");
  if (options.wholeFile && (options.request || options.finalReview)) {
    throw new Error("--whole-file is for explicit manual cleanup, not a commit or final PR review");
  }
  if (options.finalReview && paths.length && !options.request) {
    throw new Error("--final-review checks committed PR hunks; omit manual draft paths");
  }

  let gateId;
  if (options.closeout !== undefined && !options.worktree && paths.length === 0 && options.base === undefined) {
    gateId = "verifier:resource-closeout";
  }
  const { intent, result, waiver } = await resolveVerificationInvocation(options.request, gateId, {
    allowWholeRunWaiver: options.closeout === undefined,
    invalidNextCheck:
      "Use the active request's host-injected handle and explicit scope. For full PR verification: automatic --request <current-handle> --full --base <actual-PR-base> <changed-path...>.",
  });
  if (result) {
    await writeResults([result], options);
    return;
  }

  let priorReview;
  if (options.finalReview && !options.fresh && options.githubPr && options.targetBranch) {
    priorReview = { pullRequest: options.githubPr, targetBranch: options.targetBranch };
  }
  let selectedPaths = paths;
  if (options.base !== undefined && intent) {
    // Host-supplied paths describe the transcript; they do not authorize a draft audit.
    selectedPaths = [];
  } else if (options.wholeFile) {
    selectedPaths = [...paths, ...options.wholeFile];
  }

  let githubPr;
  if (options.base && !selectedPaths.length && !options.wholeFile && !options.full && !options.finalReview) {
    githubPr = options.githubPr;
  }
  const tipTargetBranch = githubPr ? options.targetBranch : undefined;

  const cwd = process.cwd();
  let progress;
  if (options.progress || (process.stdout.isTTY && process.stderr.isTTY)) {
    progress = createAutomaticProgress();
  }
  const publishResult = progress || process.env.PI_TOOL_CALL_ID ? publishVerificationFinding : undefined;

  const scope = {
    paths: selectedPaths,
    worktree: options.worktree,
    base: options.base,
    githubPr,
    tipTargetBranch,
    priorReview,
    finalReview: options.finalReview,
    wholeFile: options.wholeFile,
    request: options.request,
    full: options.full,
    lintBudgetMs: options.lintBudgetMs,
    closeout: options.closeout,
    maxSourceBytes: options.maxSourceBytes,
    waiver,
  };
  const results = await runRestartableCommand(
    "automatic",
    scope,
    options,
    () =>
      automaticResults(cwd, selectedPaths, options, intent, waiver, {
        githubPr,
        tipTargetBranch,
        priorReview,
        publishResult,
      }),
    progress,
  );
  await reportSelectedChecks(results, options, waiver);
}

function createAutomaticProgress() {
  const stderr = process.stderr;
  const mutable = stderr.isTTY;
  let findingLine;
  let renderedRows = 0;

  function clearFinding() {
    if (!renderedRows) return;

    stderr.cursorTo(0);
    if (renderedRows > 1) stderr.moveCursor(0, 1 - renderedRows);
    stderr.write("\u001b[0J");
    renderedRows = 0;
  }

  function drawFinding() {
    if (!mutable || !findingLine) return;

    const width = Math.max(2, stderr.columns - 1);
    let column = 0;
    let display = "";
    renderedRows = 1;
    for (const character of `[verifier progress] ${findingLine}`) {
      const columns = character.codePointAt(0) <= 127 ? 1 : 2;
      if (column + columns > width) {
        display += "\n";
        renderedRows += 1;
        column = 0;
      }
      display += character;
      column += columns;
    }
    stderr.write(display);
  }

  function write(message) {
    clearFinding();
    stderr.write(`[verifier progress] ${message}\n`);
    drawFinding();
  }

  return {
    started() {
      write("Automatic verification started.");
    },
    checkStarted(check, elapsedMs) {
      let details = `${elapsedMs} ms run elapsed`;
      if (check.timeoutMs !== undefined) {
        details += `; enforced timeout: ${check.timeoutMs} ms`;
      }

      write(`Check ${check.id} started (${details}).`);
    },
    checkReturned(check) {
      write(`Check ${check.id} returned ${check.status} (${check.durationMs} ms check elapsed).`);
    },
    checkRestored(check) {
      write(`Check ${check.id} restored ${check.status} from the interrupted run.`);
    },
    findingChanged(finding, { stale = false } = {}) {
      clearFinding();

      findingLine = finding ? formatScopedFinding(finding) : undefined;
      if (stale) {
        write("Provisional finding withdrawn: selected inputs changed.");
      } else if (mutable) {
        drawFinding();
      } else if (findingLine) {
        write(findingLine);
      }
    },
    cancelled(signal, elapsedMs) {
      write(`Automatic verification cancelled by ${signal} (${elapsedMs} ms elapsed).`);
    },
    finished(elapsedMs, runId) {
      write(
        `Automatic verification coordinator finished (${elapsedMs} ms elapsed). Inspect this run: /verifier timings ${runId}`,
      );
    },
  };
}

// Path/whole-file selectors on a direct invocation are a manual audit, not published review.
function deliveryReviewScope(options, intent, paths) {
  if (options.base === undefined) return;
  if (options.finalReview) return "final";
  if (intent || (!paths.length && !options.wholeFile)) return "commit";
}

async function automaticResults(
  cwd,
  paths,
  options,
  intent,
  waiver,
  { githubPr, tipTargetBranch, priorReview, publishResult },
) {
  let selectionReason = intent?.selectionReason ?? "manual-automatic";
  if (options.finalReview) selectionReason = "full-delivery";
  else if (intent?.selectionReason === "explicit-work-level") selectionReason = `explicit-${intent.level}`;

  const verification = {
    cwd,
    maxSourceBytes: options.maxSourceBytes,
    lintBudgetMs: options.lintBudgetMs,
    full: options.full,
    fresh: options.fresh,
    workLevel: options.full || options.finalReview ? "normal" : intent?.level,
    reuseExisting: !options.fresh && !options.full && !options.finalReview && intent?.level === "normal",
    selectionReason,
    waiver,
    publishResult,
  };
  let results = [];
  if (waiver?.id === "verification" && (options.worktree || paths.length > 0 || options.base !== undefined)) {
    results.push(waivedVerificationResult(waiver));
  } else if (options.worktree) {
    results = await runCurrentAutomaticVerification(verification);
  } else if (paths.length > 0 || options.base !== undefined) {
    const reviewScope = deliveryReviewScope(options, intent, paths);
    const fastOnly =
      reviewScope === "commit" && intent?.level === "normal" && !options.full && options.maxSourceBytes === undefined;
    results = await runAutomaticVerificationForPaths({
      ...verification,
      changedPaths: paths,
      baseRef: options.base,
      githubPr,
      tipTargetBranch,
      priorReview,
      reviewScope,
      fastOnly,
      wholeFilePaths: options.wholeFile,
    });
  } else if (options.full && options.closeout === undefined) {
    process.stderr.write(
      "No verification scope supplied; no checks ran and no verdict was produced.\n" +
        "For a PR, use: automatic --request <current-handle> --full --base <ref> <changed-path...>\n",
    );
  }
  if (options.closeout !== undefined) {
    if (waiver?.id === "verifier:resource-closeout") {
      results.push(waivedVerificationResult(waiver));
    } else {
      const closeout = await timeVerificationCheck("verifier:resource-closeout", () =>
        verifyResourceCloseout({
          cwd,
          receiptPath: options.closeout,
        }),
      );
      results.push(closeout);
    }
  }
  return results;
}
