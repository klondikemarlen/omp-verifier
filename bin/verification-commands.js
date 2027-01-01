import { InvalidArgumentError, Option } from "commander";

import { addReportingOptions, parseLintBudget, parseWholeNumber } from "#root/bin/cli-options.js";
import { writeFinalResults, writeJson, writeResults } from "#root/bin/cli-output.js";
import { collectionProgress } from "#root/bin/collection-progress.js";
import { collectionPlan } from "#root/omp-plugin/collection-plan.js";
import { announceCollection, collectionObserver, collectionRelay } from "#root/omp-plugin/collection-messages.js";
import { captureFinalReviewTarget, ReviewTargetMismatch } from "#root/omp-plugin/fresh-reviewer-target.js";
import { runCollection } from "#root/omp-plugin/collection-run.js";
import { addAssessmentOptions, reportSelectedChecks } from "#root/bin/one-shot-assessment.js";
import { formatRunTimings, formatVerificationInventory } from "#root/omp-plugin/reporters.js";
import { explainReviewWait, formatReviewWait } from "#root/omp-plugin/review-wait-report.js";
import { isVerificationRuleId } from "#root/omp-plugin/manual-run-arguments.js";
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
import { formatReviewAdvice, formatScopedFinding } from "#root/omp-plugin/verification-progress.js";
import { readTimingHistory } from "#root/omp-plugin/timing-history.js";
import { defaultPackageDirectory, discoverVerificationChecks } from "#root/omp-plugin/verification-catalog.js";
import { withVerificationRestart } from "#root/omp-plugin/verification-restart.js";
import {
  automaticActivationDisclosure,
  automaticTierHelp,
  projectToolsConsent,
  readVerifierMode,
  verifierModeCommand,
  verifierModes,
  verifierTierCommand,
  verifierTiers,
} from "#root/omp-plugin/verifier-mode.js";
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
    .usage(`[${verifierModes.join("|")}] [options]`)
    .description("Show or set the shared verifier mode")
    .option(projectToolsConsent, "enable Automatic project tools and model calls across this profile")
    .addHelpText("after", `\n${automaticActivationDisclosure.join("\n")}`)
    .option("--investigate", "allow project source searches and additional model calls across this profile")
    .option(
      "--prompt-history",
      "share recent conversation text with Quality Scoped Readability (requires --investigate)",
    )
    .action(async (value, { allowProjectTools, investigate, promptHistory }) => {
      const args = value === undefined ? [] : [value];
      if (allowProjectTools) {
        args.push(projectToolsConsent);
      }
      if (investigate) {
        args.push("--investigate");
      }
      if (promptHistory) {
        args.push("--prompt-history");
      }
      process.stdout.write(`${await verifierModeCommand(args)}\n`);
    });

  program
    .command("tier [value]")
    .usage(`[${verifierTiers.join("|")}]`)
    .description("Show or set the shared verification tier")
    .addHelpText("after", `\nCheck scope by tier:\n${automaticTierHelp}`)
    .action(async (value) => {
      process.stdout.write(`${await verifierTierCommand(value === undefined ? [] : [value])}\n`);
    });

  const run = program
    .command("run [target...]")
    .usage("[latest|hash|file|directory|--repo] [options]")
    .description("Verify worktree changes, a commit, one file, or tracked files under a directory")
    .option("--repo", "check tracked working files across the repository, one rule at a time")
    .option("--rule <provider:id>", "select one verification rule for the target", parseRunRule)
    .addHelpText("after", "\nWithout a target, verify draft changes if present, otherwise the latest commit.");
  addManualVerificationOptions(run).action(runChecks);

  const lint = program
    .command("lint <changed-path...>")
    .description("Run existing project lint tooling with an explicit time budget")
    .option("--fresh", freshDescription)
    .requiredOption("--budget-ms <milliseconds>", "execution budget (1–600000)", parseLintBudget);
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
    .addOption(new Option("--require-background-review").hideHelp())
    .option("--whole-file <path...>", "include unchanged lines in these selected PR files for cleanup; requires --base")
    .option("--full", "select all applicable checks without widening the source scope")
    .option(
      "--lint-budget-ms <milliseconds>",
      "shared project lint budget (1–600000); requires --full",
      parseLintBudget,
    )
    .option("--closeout <receipt.json>", "also verify declared final resource dispositions")
    .option("--max-source-bytes <bytes>", "source capture budget (16000–256000)", parseSourceByteLimit);
  addAssessmentOptions(automatic);
  addReportingOptions(automatic, {
    failuresOnly: true,
  }).action(verifyAutomatic);
}

function addManualVerificationOptions(command) {
  command
    .addOption(new Option("--tier <tier>", "override the shared verification tier for this run").choices(verifierTiers))
    .option("--fresh", freshDescription)
    .option("--max-source-bytes <bytes>", "source capture budget (16000–256000)", parseSourceByteLimit);
  addAssessmentOptions(command);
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
    checks: checks.map(({ id, label, description, cost, recommendedUse, pathTriggers, mode, repositoryScope }) => ({
      id,
      label,
      description,
      ...(cost && { cost }),
      ...(recommendedUse && { recommendedUse }),
      ...(pathTriggers ? { pathTriggers } : {}),
      ...(repositoryScope && { repositoryScope }),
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

export const backgroundReport = process.env.OMP_VERIFIER_BACKGROUND === "1";
delete process.env.OMP_VERIFIER_BACKGROUND;

export class VerificationUsageError extends Error {}

async function runChecks(selectors, options, command) {
  options.backgroundReport = backgroundReport;
  if (selectors.some(isVerificationRuleId)) {
    throw new VerificationUsageError("Use --rule=provider:id instead of a positional check ID");
  }
  if (selectors.length > 1 || (options.repo && selectors.length)) {
    throw new VerificationUsageError("Run accepts one target: latest, a commit hash, a file, a directory, or --repo");
  }
  const [target] = selectors;
  if (target === "") throw new VerificationUsageError("Run target cannot be empty");

  const startedAt = performance.now();
  if (options.handoff && !options.model) throw new VerificationUsageError("--handoff requires --model");
  const tier = options.tier ?? (await readVerifierMode()).tier;
  const maxSourceBytes = options.maxSourceBytes ?? (tier === "quality" ? 64_000 : undefined);

  const selection = { cwd: process.cwd(), target, repo: options.repo, tier, rule: options.rule };
  const plan = await collectionPlan(selection, announceCollection);
  if (plan) {
    const interactive = process.stdout.isTTY && command.getOptionValueSource("reporter") !== "cli";
    const reporter = interactive ? "text" : options.reporter;
    const labels = new Map(plan.units.map(({ check }) => [check.id, check.label]));
    const repo = Boolean(options.repo);
    const collection = { target: plan.target, tracked: plan.tracked, repo };
    const progress = collectionObserver(reporter === "text" ? collectionProgress() : undefined);
    const results = await runRestartableCommand(
      "run",
      { ...selection, model: options.model, maxSourceBytes },
      options,
      () => runCollection(plan, selection, { ...options, tier, maxSourceBytes }, progress),
    );
    await writeFinalResults(results, {
      ...options,
      reporter,
      inlineReviewPage: false,
      onDemandReport: { tier, startedAt, labels, collection },
    });
    if (results.some(({ status }) => status === "SUPERSEDED" || (options.model && status === "PENDING"))) {
      process.exitCode = 1;
    }
    return;
  }
  const onDemandReport = { tier, startedAt, labels: new Map() };
  async function execute(cwd, resolvedTarget) {
    const selection = {
      target: resolvedTarget,
      rule: options.rule,
      tier,
      model: options.model,
      maxSourceBytes,
    };
    const results = await runRestartableCommand("run", selection, options, () =>
      runInstalledVerificationChecks({
        cwd,
        ...selection,
        reportLabels: onDemandReport.labels,
        fresh: options.fresh,
      }),
    );
    await reportSelectedChecks(results, {
      ...options,
      onDemandReport: { ...onDemandReport, selectedTarget: resolvedTarget },
      cwd,
    });
  }

  return withRunTarget(process.cwd(), target, execute);
}

async function lintPaths(paths, options) {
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
  options.backgroundReport = backgroundReport;
  if (options.requireBackgroundReview && !backgroundReport) {
    throw new VerificationUsageError("Background final review requires an interactive Verifier session");
  }
  const startedAt = performance.now();
  if (backgroundReport && (!options.finalReview || !options.base || !options.pullRequest || !options.targetBranch)) {
    throw new VerificationUsageError(
      "Background final review requires --final-review, --base, --pull-request, and --target-branch",
    );
  } else if (!backgroundReport && options.pullRequest && !options.model) {
    throw new VerificationUsageError("--pull-request requires --model");
  }
  if (options.handoff && !options.model) throw new VerificationUsageError("--handoff requires --model");
  if (options.lintBudgetMs !== undefined && !options.full) {
    throw new VerificationUsageError("--lint-budget-ms requires --full");
  }

  if (options.worktree && paths.length > 0) {
    throw new VerificationUsageError("--worktree cannot be combined with changed paths");
  }
  if (options.wholeFile && options.base === undefined) {
    throw new VerificationUsageError("--whole-file requires --base and exact paths in the PR");
  }
  if (options.finalReview && options.base === undefined)
    throw new VerificationUsageError("--final-review requires --base");
  if (options.wholeFile && options.finalReview) {
    throw new VerificationUsageError("--whole-file is for explicit manual cleanup, not a commit or final PR review");
  }
  if (options.finalReview && paths.length) {
    throw new VerificationUsageError("--final-review checks committed PR hunks; omit manual draft paths");
  }

  let priorReview;
  if (options.finalReview && !options.fresh && options.githubPr && options.targetBranch) {
    priorReview = { pullRequest: options.githubPr, targetBranch: options.targetBranch };
  }
  const selectedPaths = options.wholeFile ? [...paths, ...options.wholeFile] : paths;

  let githubPr;
  if (options.base && !selectedPaths.length && !options.wholeFile && !options.full && !options.finalReview) {
    githubPr = options.githubPr;
  }
  const tipTargetBranch = githubPr ? options.targetBranch : undefined;

  const cwd = process.cwd();
  let progress;
  if (backgroundReport) {
    progress = createAutomaticProgress(options.model, collectionRelay());
  } else if (options.progress || (process.stdout.isTTY && process.stderr.isTTY)) {
    progress = createAutomaticProgress(options.model);
  }
  let publishResult;
  if (!backgroundReport && (progress || process.env.PI_TOOL_CALL_ID)) {
    publishResult = publishVerificationFinding;
  }

  let review;
  if (backgroundReport) {
    options.onDemandReport = { startedAt, labels: new Map() };
    try {
      review = await captureFinalReviewTarget(cwd, options);
    } catch (error) {
      return writeResults([finalReviewBlocker(error)], options);
    }
  }

  const scope = {
    paths: selectedPaths,
    worktree: options.worktree,
    base: options.base,
    githubPr,
    tipTargetBranch,
    priorReview,
    finalReview: options.finalReview,
    wholeFile: options.wholeFile,
    full: options.full,
    lintBudgetMs: options.lintBudgetMs,
    closeout: options.closeout,
    maxSourceBytes: options.maxSourceBytes,
  };
  if (review) {
    scope.target = review.target;
    scope.model = options.model;
  }
  const results = await runRestartableCommand(
    "automatic",
    scope,
    options,
    () =>
      automaticResults(cwd, selectedPaths, options, {
        githubPr,
        tipTargetBranch,
        priorReview,
        publishResult,
      }),
    progress,
  );
  if (review) {
    options.confirmResults = async (rows) => {
      try {
        await review.revalidate(rows);
        return rows;
      } catch (error) {
        return [finalReviewBlocker(error)];
      }
    };
    const current = await options.confirmResults(results);
    if (current !== results) {
      return writeResults(current, options);
    }
  }
  await reportSelectedChecks(results, options, progress);
}

function finalReviewBlocker(error) {
  let evidence = "Check the delivery base, checkout remotes and access to the PR/MR host.";
  if (error instanceof ReviewTargetMismatch) {
    evidence = error.message;
  }
  return {
    id: "verifier:pr-eligibility",
    status: "BLOCKED",
    summary: "Could not confirm the live PR/MR for final review",
    evidence,
  };
}

function createAutomaticProgress(model, relay) {
  const started = performance.now();
  const activity = relay && collectionObserver();
  const stderr = process.stderr;
  const mutable = !relay && stderr.isTTY;
  let findingLine;
  let renderedRows = 0;
  const active = new Map();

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
    if (relay) {
      relay([message]);
      return;
    }

    clearFinding();
    stderr.write(`[verifier progress] ${message}\n`);
    drawFinding();
  }

  return {
    started() {
      if (relay) {
        announceCollection();
      }
      write("Automatic verification started.");
    },
    checkStarted(check, elapsedMs) {
      activity?.step(check);
      let details = `${elapsedMs} ms run elapsed`;
      if (check.timeoutMs !== undefined) {
        details += `; enforced timeout: ${check.timeoutMs} ms`;
      }

      write(`Check ${check.id} started (${details}).`);
    },
    checkReturned(check) {
      activity?.result(check);
      write(`Check ${check.id} returned ${check.status} (${check.durationMs} ms check elapsed).`);
    },
    checkRestored(check) {
      activity?.result(check);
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
      if (model) {
        write(`Selection took ${elapsedMs} ms. Inspect review activity: /verifier timings ${runId}`);
        return;
      }
      const parent = backgroundReport ? "" : " Parent job unknown.";
      write(
        `Automatic verification coordinator finished (${elapsedMs} ms elapsed).${parent} Inspect review activity: /verifier timings ${runId}`,
      );
    },
    interrupted(signal) {
      write(`Review interrupted by ${signal}; unfinished checks are not verdicts.`);
    },
    withdrawPass(id, result) {
      write(`${result.status} ${id} · provisional PASS withdrawn${formatReviewAdvice(result)}`);
    },
    async assess(id, { waiting, recheck }, run) {
      const review = { phase: "activity unknown" };
      let timer;
      const elapsed = () => `${Math.round(performance.now() - started)} ms run elapsed`;
      function render() {
        const rows = [];
        for (const [check, entry] of active) {
          const seconds = Math.floor((performance.now() - entry.started) / 1000);
          rows.push(`RUN ${check} · ${seconds}s · ${waiting()} waiting · ${entry.phase}`);
        }
        clearFinding();
        findingLine = rows.length ? `${rows.join(" | ")} · ${elapsed()}` : undefined;
        drawFinding();
      }

      async function update(readProgress) {
        const snapshot = await readProgress().catch(() => undefined);
        if (!active.has(id)) return;
        const phase = reviewPhase(snapshot);
        const now = performance.now();
        if (phase !== review.phase) {
          activity?.step(id);
        }
        if (mutable || phase !== review.phase || now - review.lastShown >= 15000) {
          review.phase = phase;
          review.lastShown = now;
          if (mutable) render();
          else
            write(
              `RUN ${id} · ${Math.floor((now - review.started) / 1000)}s · ${waiting()} waiting · ${phase} · ${elapsed()}`,
            );
        }
        timer = setTimeout(update, 1000, readProgress);
        timer.unref();
      }

      let result;
      try {
        result = await run((readProgress) => {
          activity?.step(id);
          review.started = performance.now();
          review.lastShown = review.started;
          active.set(id, review);
          if (mutable) render();
          else write(`RUN ${id} · 0s · ${waiting()} waiting · ${review.phase} · ${elapsed()}`);
          timer = setTimeout(update, 1000, readProgress);
          timer.unref();
        });
      } finally {
        clearTimeout(timer);
        active.delete(id);
        if (mutable) render();
      }

      const duration =
        review.started === undefined ? "" : `${Math.round(performance.now() - review.started)} ms review; `;
      activity?.result(result);
      const status = recheck && result.status === "PASS" ? "Provisional PASS" : result.status;
      write(`${status} ${id} (${duration}${elapsed()})${formatReviewAdvice(result)}`);
      return result;
    },
  };
}

function reviewPhase(snapshot) {
  if (!snapshot) return "activity unknown";
  if (snapshot.submitted) return "confirming verdict";
  const { renewals, delivered, pages } = snapshot;
  const prefix = renewals ? `evidence renewed ${renewals} · ` : "";
  if (!pages) return `${prefix}activity unknown`;
  const phase = delivered === pages ? "awaiting verdict" : "reading";
  return `${prefix}${delivered}/${pages} pages delivered · ${phase}`;
}

// Path/whole-file selectors on a direct invocation are a manual audit, not published review.
function deliveryReviewScope(options, paths) {
  if (options.base === undefined) return;
  if (options.finalReview) return "final";
  if (!paths.length && !options.wholeFile) return "commit";
}

async function automaticResults(cwd, paths, options, { githubPr, tipTargetBranch, priorReview, publishResult }) {
  const verification = {
    cwd,
    maxSourceBytes: options.maxSourceBytes,
    lintBudgetMs: options.lintBudgetMs,
    full: options.full,
    fresh: options.fresh,
    reuseExisting: !options.fresh && !options.full && !options.finalReview,
    selectionReason: options.finalReview ? "full-delivery" : "manual-automatic",
    publishResult,
  };
  let results = [];
  if (options.worktree) {
    results = await runCurrentAutomaticVerification(verification);
  } else if (paths.length > 0 || options.base !== undefined) {
    const reviewScope = deliveryReviewScope(options, paths);
    results = await runAutomaticVerificationForPaths({
      ...verification,
      changedPaths: paths,
      baseRef: options.base,
      githubPr,
      tipTargetBranch,
      priorReview,
      reviewScope,
      wholeFilePaths: options.wholeFile,
    });
  } else if (options.full && options.closeout === undefined) {
    process.stderr.write(
      "No verification scope supplied; no checks ran and no verdict was produced.\n" +
        "For a PR, use: automatic --full --base <ref>\n",
    );
  }
  if (options.closeout !== undefined) {
    const closeout = await timeVerificationCheck("verifier:resource-closeout", () =>
      verifyResourceCloseout({
        cwd,
        receiptPath: options.closeout,
      }),
    );
    results.push(closeout);
  }
  return results;
}
