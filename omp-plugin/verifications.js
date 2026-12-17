import { access } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import packageManifest from "../package.json" with { type: "json" };
import { isFastVerificationCheck, matchesGlob } from "#root/omp-plugin/automatic-selection.js";
import { prepareSemanticEvaluation } from "#root/omp-plugin/semantic-evaluations.js";
import {
  availableTipApplicabilityPath,
  defaultPackageDirectory,
  discoverAutomaticVerification,
  discoverVerificationChecks,
  projectPath,
} from "#root/omp-plugin/verification-catalog.js";
import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { selectedFile } from "#root/omp-plugin/run-target.js";
import { readViewedPaths } from "#root/omp-plugin/github-viewed-paths.js";
import { cleanPullRequestPaths, confirmFreshReviewerTarget } from "#root/omp-plugin/fresh-reviewer-target.js";
import { deliveryFindingEligibility, verificationScope } from "#root/omp-plugin/finding-scope.js";
import { MAX_FILE_EVIDENCE_BYTES, MAX_INVENTORY_FILE_BYTES } from "#root/omp-plugin/semantic-project-source.js";
import {
  markVerificationTimeout,
  recordRestoredCheck,
  timeVerificationCheck,
  verificationCancellationSignal,
} from "#root/omp-plugin/run-timings.js";
import {
  captureVerificationFreshness,
  ObsoleteVerificationSource,
  obsoleteVerificationResult,
  revalidateVerificationResult,
  revalidateVerificationResults,
} from "#root/omp-plugin/verification-freshness.js";
import { currentVerificationRestart } from "#root/omp-plugin/verification-restart.js";
import { waivedVerificationResult } from "#root/omp-plugin/waived-verification-result.js";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 64_000;
const MAX_FIELD_LENGTH = 4_000;
const STATUSES = new Set(["PASS", "FAIL", "BLOCKED"]);
const NODE_RUNTIME = "node";
export const DEFAULT_PROJECT_LINT_BUDGET_MS = 100_000;
export const MAX_PROJECT_LINT_BUDGET_MS = 600_000;
const PROJECT_LINT_PROVIDER_ALLOWANCE_MS = 20_000;
const PROJECT_LINT_ENTRY = "omp-plugin/project-lint-check.mjs";
const BUNDLED_LINT_ENTRY_PATH = fileURLToPath(new URL("../" + PROJECT_LINT_ENTRY, import.meta.url));
const AUTOMATIC_SOURCE_RECOVERY = Object.freeze({
  chunkBytes: MAX_FILE_EVIDENCE_BYTES,
  maxSourceBytes: MAX_INVENTORY_FILE_BYTES,
  modelContext: "unavailable",
});

function blocked(id, summary, evidence) {
  return { id, status: "BLOCKED", summary, ...(evidence ? { evidence } : {}) };
}

function validString(value, name, required = true) {
  if (typeof value !== "string" || (required && !value.trim()) || value.length > MAX_FIELD_LENGTH) {
    throw new Error(
      `${name} must be a ${required ? "non-empty " : ""}string no longer than ${MAX_FIELD_LENGTH} characters`,
    );
  }
  return value;
}

function resultFromOutput(check, output, { reportNotApplicable = false, executedEntryPath } = {}) {
  if (output.length > MAX_OUTPUT_BYTES) return blocked(check.id, "Verification output exceeded the limit");

  let result;
  try {
    result = JSON.parse(output);
  } catch {
    return {
      ...blocked(
        check.id,
        "Verification did not return one JSON result",
        output.slice(0, MAX_FIELD_LENGTH) || "Check stdout was empty.",
      ),
      nextCheck: `Fix ${check.id} to write one JSON object with status and summary, then rerun that check.`,
    };
  }

  try {
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("result must be an object");
    const summary = validString(result.summary, "summary");
    const notApplicable = result.status === "N/A";
    if (notApplicable && !reportNotApplicable) return null;
    if (!notApplicable && !STATUSES.has(result.status)) throw new Error("status must be PASS, FAIL, BLOCKED, or N/A");
    const evidence = result.evidence === undefined ? undefined : validString(result.evidence, "evidence", false);
    const nextCheck = result.nextCheck === undefined ? undefined : validString(result.nextCheck, "nextCheck", false);
    if (notApplicable) {
      return { id: check.id, status: "N/A", summary };
    }

    const installedProjectLint =
      (result.lintBudgetExhaustedMs !== undefined || result.lintVerdicts !== undefined) &&
      ((check.id === "verifier:project-lint" && executedEntryPath === BUNDLED_LINT_ENTRY_PATH) ||
        isInstalledProjectLint(check, resolve(defaultPackageDirectory())));
    let lintVerdicts;
    if (
      installedProjectLint &&
      result.status !== "PASS" &&
      typeof result.lintVerdicts === "string" &&
      result.lintVerdicts.length <= MAX_FIELD_LENGTH
    ) {
      lintVerdicts = result.lintVerdicts;
    }
    let lintBudgetExhaustedMs;
    if (result.lintBudgetExhaustedMs !== undefined && installedProjectLint) {
      validateProjectLintBudget(result.lintBudgetExhaustedMs);
      lintBudgetExhaustedMs = result.lintBudgetExhaustedMs;
    }

    return {
      id: check.id,
      status: result.status,
      summary,
      ...(evidence
        ? {
            evidence,
          }
        : {}),
      ...(nextCheck
        ? {
            nextCheck,
          }
        : {}),
      ...(lintVerdicts
        ? {
            lintVerdicts,
          }
        : {}),
      ...(lintBudgetExhaustedMs !== undefined
        ? {
            lintBudgetExhaustedMs,
          }
        : {}),
    };
  } catch (error) {
    return blocked(check.id, "Verification returned an invalid result", error.message);
  }
}

function selectedReviewHunks(delivery, changedPaths, renames = []) {
  if (
    !delivery.baseRef ||
    !delivery.baseCommit ||
    !delivery.mergeBaseCommit ||
    !delivery.headCommit ||
    !delivery.comparisonCommit ||
    !delivery.removedLineRanges ||
    typeof delivery.removedLineRanges !== "object" ||
    Array.isArray(delivery.removedLineRanges) ||
    delivery.wholeFilePaths.length
  ) {
    throw new Error("Changed-line execution requires both sides of a committed hunk scope");
  }

  const selectedPaths = new Set(changedPaths);

  for (const { from, to } of renames) {
    if (!selectedPaths.has(to) && (delivery.lineRanges[to]?.length || delivery.removedLineRanges[to]?.length)) {
      throw new Error(`Changed hunks for renamed source ${from} are keyed by the unselected destination ${to}`);
    }
  }

  return {
    reviewScope: delivery.reviewScope,
    baseRef: delivery.baseRef,
    comparisonCommit: delivery.comparisonCommit,
    changedPaths,
    renames,
  };
}

function verificationEnvironment(changedPaths, delivery, lintRestartDirectory, freshness) {
  const environment = { ...process.env };
  delete environment.OMP_VERIFIER_CHANGED_PATHS;
  delete environment.OMP_VERIFIER_PR_SCOPE;
  delete environment.OMP_VERIFIER_LINT_RESTART_DIRECTORY;
  delete environment.OMP_VERIFIER_LINT_RESTART_SCOPE;
  delete environment.OMP_VERIFIER_LINT_CHANGED_FILES_ONLY;
  if (lintRestartDirectory) {
    environment.OMP_VERIFIER_LINT_RESTART_DIRECTORY = lintRestartDirectory;
    if (freshness) environment.OMP_VERIFIER_LINT_RESTART_SCOPE = freshness.digest;
  }

  if (!changedPaths) {
    return environment;
  }

  environment.OMP_VERIFIER_CHANGED_PATHS = JSON.stringify(changedPaths);
  if (delivery) {
    const eligibility = deliveryFindingEligibility(delivery, changedPaths);
    environment.OMP_VERIFIER_PR_SCOPE = JSON.stringify({
      version: 1,
      baseCommit: delivery.baseCommit,
      mergeBaseCommit: delivery.mergeBaseCommit,
      headCommit: delivery.headCommit,
      ...eligibility,
      ...(delivery.reviewScope === undefined ? {} : selectedReviewHunks(delivery, changedPaths, eligibility.renames)),
    });
  }
  return environment;
}

export function validateProjectLintBudget(budgetMs) {
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 1 || budgetMs > MAX_PROJECT_LINT_BUDGET_MS) {
    throw new RangeError(
      `Project lint budget must be a whole number between 1 and ${MAX_PROJECT_LINT_BUDGET_MS} milliseconds`,
    );
  }
}

function isInstalledProjectCheck(check, packageDirectory, id, entry) {
  return (
    check.id === id &&
    check.packageName === "omp-verifier" &&
    check.manifestPath === join(packageDirectory, "omp-verifier", "package.json") &&
    check.entryPath === join(check.packagePath, entry)
  );
}

function isInstalledProjectLint(check, packageDirectory) {
  return isInstalledProjectCheck(check, packageDirectory, "verifier:project-lint", PROJECT_LINT_ENTRY);
}

async function prepareSemanticCheck(
  check,
  cwd,
  changedPaths,
  repositoryRoot,
  maxSourceBytes,
  { automaticScope, sourceRecovery, reuseExisting, fresh, selectionReason },
) {
  let scopePaths = changedPaths;
  let scopeRoot = repositoryRoot;
  if (!scopePaths) {
    const changeSet = await changedProjectPaths(cwd);
    if (changeSet.error) {
      return blocked(check.id, "Could not inspect changed paths", changeSet.error);
    }

    scopePaths = changeSet.paths;
    scopeRoot = changeSet.repositoryRoot || repositoryRoot;
  } else if (scopeRoot === cwd) {
    const root = await projectRepositoryRoot(cwd);
    if (!root.error) scopeRoot = root.repositoryRoot;
  }
  return prepareSemanticEvaluation({
    check,
    cwd,
    changedPaths: scopePaths,
    repositoryRoot: scopeRoot,
    maxSourceBytes,
    sourceRecovery,
    automaticScope,
    reuseExisting,
    fresh,
    selectionReason,
  });
}

async function executeVerificationCheck(
  check,
  cwd,
  environment,
  timeoutMs,
  {
    entryPath = check.entryPath,
    lintBudgetMs,
    reportNotApplicable,
    hardTimeout = false,
    signal = verificationCancellationSignal(),
  } = {},
) {
  const args = [entryPath];
  if (lintBudgetMs !== undefined) {
    args.push(String(lintBudgetMs));
  }

  try {
    signal?.throwIfAborted();
    const { stdout, stderr } = await execFileAsync(NODE_RUNTIME, args, {
      cwd,
      env: environment,
      timeout: timeoutMs,
      killSignal: hardTimeout ? "SIGKILL" : "SIGTERM",
      maxBuffer: MAX_OUTPUT_BYTES,
      signal,
    });
    if (stderr) return blocked(check.id, "Verification wrote to stderr", stderr.slice(0, MAX_FIELD_LENGTH));
    return resultFromOutput(check, stdout.trim(), { reportNotApplicable, executedEntryPath: entryPath });
  } catch (error) {
    signal?.throwIfAborted();

    if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return blocked(check.id, "Verification output exceeded the limit");
    }
    // execFile kills for maxBuffer or timeout; cancellation was handled above.
    if (error?.killed && timeoutMs > 0) {
      return markVerificationTimeout(blocked(check.id, "Verification timed out"));
    }

    if (typeof error?.code === "number" && !error.stderr) {
      const result = resultFromOutput(check, String(error.stdout || "").trim(), { executedEntryPath: entryPath });
      if (result?.status === "FAIL" || result?.status === "BLOCKED") return result;
    }
    if (typeof error?.code === "number")
      return blocked(
        check.id,
        `Verification exited with code ${error.code}`,
        String(error.stderr || error.stdout || "").slice(0, MAX_FIELD_LENGTH),
      );
    if (error?.signal) {
      const evidence = [`Verification process terminated by ${error.signal}.`, error.stderr].filter(Boolean).join("\n");
      return blocked(check.id, "Verification could not run", evidence.slice(0, MAX_FIELD_LENGTH));
    }

    return blocked(check.id, "Verification could not run", error.message);
  }
}

async function runVerificationCheckWithRoot(check, cwd, changedPaths, repositoryRoot, maxSourceBytes, options = {}) {
  const { automaticScope, executableScope, lintBudgetMs, hardTimeout, commitFiles } = options;
  if (check.mode === "agentic") {
    return timeVerificationCheck(check.id, () =>
      prepareSemanticCheck(check, cwd, changedPaths, repositoryRoot, maxSourceBytes, options),
    );
  }

  try {
    await access(check.entryPath);
  } catch (error) {
    const result = blocked(check.id, "Verification could not run", error.message);
    return settleExecutableResult(result, executableScope);
  }

  let timeoutMs = check.timeoutMs;
  if (lintBudgetMs !== undefined) {
    timeoutMs = lintBudgetMs + PROJECT_LINT_PROVIDER_ALLOWANCE_MS;
  }

  const restart = currentVerificationRestart();
  const installedPackages = resolve(defaultPackageDirectory());
  const isProjectLint = isInstalledProjectLint(check, installedPackages);
  const isProjectFormat = isInstalledProjectCheck(
    check,
    installedPackages,
    "verifier:project-format",
    "omp-plugin/project-format-check.mjs",
  );
  const useManualScope = options.manualScope && (options.scopeProviderChecks || isProjectLint || isProjectFormat);
  const delivery = automaticScope?.delivery;
  let environment;
  try {
    if (useManualScope) {
      const workspace = await options.manualScope();
      cwd = workspace.repositoryRoot;
      changedPaths = workspace.paths;
      if (options.scopeProviderChecks && changedPaths.length === 0) {
        return { id: check.id, status: "N/A", summary: "No changed paths to verify" };
      }
    }
    environment = verificationEnvironment(
      changedPaths,
      delivery,
      isProjectLint ? restart?.directory : undefined,
      executableScope?.freshness,
    );
    if (isProjectLint && commitFiles) environment.OMP_VERIFIER_LINT_CHANGED_FILES_ONLY = "1";
  } catch (error) {
    return blocked(check.id, "Verification could not run", error.message);
  }

  let restartKey;
  if (restart && !isProjectLint && !isProjectFormat) {
    restartKey = executableScope
      ? `scoped-check:${JSON.stringify([check.id, environment.OMP_VERIFIER_PR_SCOPE ?? changedPaths, executableScope.freshness.digest])}`
      : `check:${JSON.stringify([check.id, changedPaths])}`;
  }

  if (restartKey) {
    const saved = await restart.read(restartKey);
    if (saved?.id === check.id && saved.status === "PASS") {
      const result = resultFromOutput(check, JSON.stringify(saved));
      if (result?.status === "PASS") {
        const current = await settleExecutableResult(result, executableScope);
        if (current.status === "PASS") recordRestoredCheck(current);
        return current;
      }
    }
  }

  return timeVerificationCheck(
    check.id,
    async () => {
      const result = await executeVerificationCheck(check, cwd, environment, timeoutMs, {
        lintBudgetMs,
        // Project lint uses SIGTERM to clean up its own linter process group.
        hardTimeout: hardTimeout && !isProjectLint,
        reportNotApplicable: Boolean(useManualScope),
      });
      const current = await settleExecutableResult(result, executableScope);
      if (restartKey && current?.status === "PASS") {
        const { id, status, summary, evidence, nextCheck } = current;
        await restart.save(restartKey, { id, status, summary, evidence, nextCheck });
      }
      return current;
    },
    timeoutMs,
  );
}

function settleExecutableResult(result, executableScope) {
  if (!result || !executableScope) return result;

  return revalidateVerificationResult(Object.assign(result, executableScope));
}

export async function runVerificationCheck(check, cwd, changedPaths, maxSourceBytes) {
  return runVerificationCheckWithRoot(check, cwd, changedPaths, cwd, maxSourceBytes);
}

const automaticProjectChecks = packageManifest.omp.verifications.map((check) => ({
  ...check,
  entryPath: fileURLToPath(new URL(check.entry, new URL("../", import.meta.url))),
}));
const automaticCheckTimeoutMs = 30_000;

export async function runAutomaticEditChecks(repositoryRoot, changedPaths, { tier, packageDirectory, signal }) {
  if (changedPaths.length === 0) return { results: [], selections: [] };
  if (tier === "quality") return runQualityEditChecks(repositoryRoot, changedPaths, packageDirectory, signal);

  const environment = verificationEnvironment(changedPaths);
  environment.OMP_VERIFIER_LINT_CHANGED_FILES_ONLY = "1";
  const results = await Promise.all([
    ...automaticProjectChecks.map((check) => {
      const lint = check.id === "verifier:project-lint";

      return runAutomaticEditCheck(check, repositoryRoot, environment, automaticCheckTimeoutMs, {
        lintBudgetMs: lint ? 25_000 : undefined,
        hardTimeout: !lint,
        signal,
      });
    }),
    ...(tier === "balanced" ? [runBalancedEditChecks(repositoryRoot, changedPaths, packageDirectory, signal)] : []),
  ]);

  return { results: results.flat().filter(Boolean) };
}

async function runQualityEditChecks(repositoryRoot, changedPaths, packageDirectory, signal) {
  const { results, selections } = await discoverAutomaticVerification({
    repositoryRoot,
    changedPaths,
    packageDirectory,
    includePathlessFileChecks: true,
    bundledChecks: automaticProjectChecks,
  });
  const runs = [];
  for (const { check, matches } of selections) {
    if (check.mode === "agentic" || !matches.length) continue;
    const environment = verificationEnvironment(matches.map(({ path }) => path));
    const lint = check.id === "verifier:project-lint";
    if (lint) environment.OMP_VERIFIER_LINT_CHANGED_FILES_ONLY = "1";
    runs.push(
      runAutomaticEditCheck(check, repositoryRoot, environment, check.timeoutMs, { hardTimeout: !lint, signal }),
    );
  }
  const completed = await Promise.all(runs);
  return { results: [...results, ...completed.filter(Boolean)], selections };
}

async function runAutomaticEditCheck(check, repositoryRoot, environment, timeoutMs, options) {
  const result = await executeVerificationCheck(check, repositoryRoot, environment, timeoutMs, options);
  if (result) result.label = check.label;
  return result;
}

async function runBalancedEditChecks(repositoryRoot, changedPaths, packageDirectory, signal) {
  const { checks } = await discoverVerificationChecks({ packageDirectory });
  const runs = [];
  for (const check of checks) {
    if (
      automaticProjectChecks.some(({ id }) => id === check.id) ||
      check.mode === "agentic" ||
      !withinManualTier(check, "balanced") ||
      check.recommendedUse === "manual" ||
      check.executionScope === "changed-lines" ||
      check.timeoutMs > automaticCheckTimeoutMs ||
      !check.pathTriggers?.length
    )
      continue;

    const matchingPaths = changedPaths.filter((path) =>
      check.pathTriggers.some((trigger) => matchesGlob(path, trigger)),
    );
    if (matchingPaths.length === 0) continue;
    const environment = verificationEnvironment(matchingPaths);
    runs.push(
      runAutomaticEditCheck(check, repositoryRoot, environment, check.timeoutMs, { hardTimeout: true, signal }),
    );
  }

  return Promise.all(runs);
}

function withinManualTier(check, tier) {
  if (tier === "budget") return check.mode !== "agentic" && check.cost === "low";
  if (tier === "balanced") return check.cost !== "high" && (check.cost !== undefined || check.mode !== "agentic");
  return true;
}

export async function runVerificationChecks(checks, cwd, ids = [], maxSourceBytes, waiver, tier, worktreeOnly = false) {
  const byId = new Map(checks.map((check) => [check.id, check]));
  const requestedIds = [...new Set(ids)];
  const selected = requestedIds.length === 0 ? checks : requestedIds.map((id) => byId.get(id)).filter(Boolean);
  const fastOnly = requestedIds.length === 0 && tier === undefined && maxSourceBytes === undefined;
  const unnamedBalanced = tier === "balanced" && requestedIds.length === 0;
  const unknown = requestedIds
    .filter((id) => !byId.has(id))
    .map((id) => {
      if (id === waiver?.id) return waivedVerificationResult(waiver);

      return blocked(id, "Verification check is not installed");
    });
  let manualScope;
  async function resolveManualScope() {
    const workspace = await changedProjectPaths(cwd);
    if (workspace.error) throw new Error(workspace.error);
    if (!worktreeOnly && !workspace.paths.length)
      workspace.paths = await cleanPullRequestPaths(workspace.repositoryRoot);
    return workspace;
  }

  const results = await Promise.all(
    selected.map((check) => {
      if (check.id === waiver?.id) return waivedVerificationResult(waiver);
      if (fastOnly && check.recommendedUse === "manual") {
        return { id: check.id, status: "SUPPRESSED", summary: "Provider recommends manual selection" };
      }
      if (fastOnly && !isFastVerificationCheck(check)) {
        return { id: check.id, status: "SUPPRESSED", summary: "Check deferred by fast manual verification" };
      }
      if (!withinManualTier(check, tier)) {
        return { id: check.id, status: "SUPPRESSED", summary: `Not run at the ${tier} manual tier` };
      }
      if (unnamedBalanced && check.mode === "agentic") {
        return { id: check.id, status: "SUPPRESSED", summary: "Name the check to run it at the balanced tier" };
      }

      return runVerificationCheckWithRoot(check, cwd, undefined, cwd, maxSourceBytes, {
        hardTimeout: fastOnly || unnamedBalanced,
        manualScope:
          worktreeOnly || tier === "budget" || unnamedBalanced
            ? () => (manualScope ??= resolveManualScope())
            : undefined,
        scopeProviderChecks: worktreeOnly || unnamedBalanced,
      });
    }),
  );
  return [...unknown, ...results.filter(Boolean)];
}

export async function runInstalledVerificationChecks({
  cwd,
  ids = [],
  packageDirectory,
  maxSourceBytes,
  waiver,
  tier,
  reportLabels,
  targeted,
  target,
  model,
  allApplicable,
  worktreeOnly,
  fresh,
}) {
  if (targeted) {
    return runTargetChecks({
      cwd,
      packageDirectory,
      maxSourceBytes,
      waiver,
      tier,
      reportLabels,
      fresh,
      target,
      model,
      rule: ids[0],
      allApplicable,
      worktreeOnly,
    });
  }
  const { checks, blockedResults } = await discoverVerificationChecks({ packageDirectory });
  if (reportLabels) {
    for (const { id, label } of checks) reportLabels.set(id, label);
  }
  const selectedBlocked =
    ids.length === 0 ? blockedResults : blockedResults.filter((result) => ids.includes(result.id));
  const checkResults = await runVerificationChecks(checks, cwd, ids, maxSourceBytes, waiver, tier, worktreeOnly);
  const results = [...selectedBlocked, ...checkResults];
  if (results.length === 0 && checks.length === 0) {
    results.push(blocked("verifier", "No verification checks are installed"));
  }
  return reportWaivedGate(results, waiver);
}

async function resolveRunScope(cwd, target, worktreeOnly) {
  if (target === undefined) {
    const workspace = await changedProjectPaths(cwd);
    if (workspace.error) throw new Error(workspace.error);
    if (workspace.paths.length || worktreeOnly) {
      return { repositoryRoot: workspace.repositoryRoot, changedPaths: workspace.paths, renames: workspace.renames };
    }
  }
  const { repositoryRoot, error } = await projectRepositoryRoot(cwd);
  if (error) throw new Error(error);
  if (typeof target === "string") {
    return { repositoryRoot, changedPaths: [await selectedFile(repositoryRoot, cwd, target)] };
  }
  const delivery = await captureDeliveryScope({ repositoryRoot, baseRef: "HEAD", reviewScope: "commit" });
  if (target?.commit && target.commit !== delivery.headCommit)
    throw new Error("The selected commit changed before verification");
  return { repositoryRoot, changedPaths: delivery.changedPaths, delivery };
}

async function runTargetChecks({
  cwd,
  packageDirectory,
  maxSourceBytes,
  waiver,
  tier,
  reportLabels,
  fresh,
  target,
  model,
  rule,
  allApplicable,
  worktreeOnly,
}) {
  let source;
  try {
    source = await resolveRunScope(cwd, target, worktreeOnly);
  } catch (error) {
    return [blocked("verifier:target", "Could not resolve verification target", error.message)];
  }
  const { repositoryRoot, changedPaths, delivery, renames } = source;
  const { deletedPaths = [], headCommit } = delivery ?? {};
  const {
    selections,
    results: discoveryResults,
    packageDirectory: selectedDirectory,
  } = await discoverAutomaticVerification({
    repositoryRoot,
    changedPaths,
    packageDirectory,
    includePathlessFileChecks: true,
    rule,
  });

  const results = await Promise.all(
    selections.map(async ({ check, matches, skippedResults, hasRequiredMatch }) => {
      reportLabels?.set(check.id, check.label);
      const hunkScoped = check.mode === "agentic" || check.executionScope === "changed-lines";
      const paths = matches.map(({ path }) => path).filter((path) => hunkScoped || !deletedPaths.includes(path));
      if (!paths.length) return skippedResults;
      const scope = verificationScope(
        repositoryRoot,
        paths,
        delivery,
        check.mode === "agentic" ? "semantic-findings" : "provider-owned",
      );
      if (!hunkScoped) scope.mode = "changed-files";
      if (check.id === waiver?.id) return [{ ...waivedVerificationResult(waiver), scope }];
      if (delivery && !hunkScoped && check.executionScope !== "changed-files") {
        const summary = "Provider has not declared changed-file or changed-line execution";
        return [
          ...skippedResults,
          { id: check.id, status: hasRequiredMatch ? "BLOCKED" : "SUPPRESSED", summary, scope },
        ];
      }
      const deferred = tier === "balanced" && check.mode === "agentic" && !rule && !allApplicable;
      if (!hasRequiredMatch && (!withinManualTier(check, tier) || deferred)) {
        return [
          ...skippedResults,
          { id: check.id, status: "SUPPRESSED", summary: `Not run at the ${tier} manual tier`, scope },
        ];
      }
      if (target?.isolated && check.mode === "agentic" && !model) {
        return [
          ...skippedResults,
          {
            ...blocked(
              check.id,
              "A temporary checkout cannot retain a pending review",
              "Pass --model provider/model or run from a clean checkout of the selected commit.",
            ),
            scope,
          },
        ];
      }
      try {
        const executableScope =
          check.mode === "agentic"
            ? undefined
            : { scope, freshness: await captureVerificationFreshness(scope, { delivery, renames }) };
        const result = await runVerificationCheckWithRoot(
          check,
          repositoryRoot,
          paths,
          repositoryRoot,
          maxSourceBytes,
          {
            automaticScope: delivery && hunkScoped ? { delivery, packageDirectory: selectedDirectory } : undefined,
            executableScope,
            commitFiles: true,
            hardTimeout: tier !== "quality" && !hasRequiredMatch,
            fresh,
            selectionReason: "manual-automatic",
          },
        );
        return result ? [...skippedResults, { ...result, scope: result.scope ?? scope }] : skippedResults;
      } catch (error) {
        if (error instanceof ObsoleteVerificationSource)
          return [...skippedResults, obsoleteVerificationResult(check.id)];
        return [...skippedResults, { ...blocked(check.id, "Could not verify selected inputs", error.message), scope }];
      }
    }),
  );
  const reported = [...discoveryResults, ...results.flat()];
  if (!reported.length) {
    reported.push({
      id: rule ?? (delivery ? "verifier:commit" : "verifier:target"),
      status: "N/A",
      summary: delivery ? `No checks applied to commit ${headCommit}` : "No checks applied to the selected files",
      scope: verificationScope(repositoryRoot, changedPaths, delivery, "provider-owned"),
    });
  }
  return reportWaivedGate(reported, waiver);
}

function reportWaivedGate(results, waiver) {
  if (!waiver) return results;

  const reported = [];
  let reportedWaiver = false;
  for (const result of results) {
    if (result.id !== waiver.id) {
      reported.push(result);
      continue;
    }

    if (!reportedWaiver) {
      reported.push(waivedVerificationResult(waiver));
      reportedWaiver = true;
    }
  }
  return reported;
}

async function suppressInapplicableTipCheck(check, repositoryRoot, selectedPaths, delivery) {
  const signal = verificationCancellationSignal();
  signal?.throwIfAborted();

  const entryPath = await availableTipApplicabilityPath(check);
  signal?.throwIfAborted();
  if (!entryPath) return undefined;

  let environment;
  try {
    environment = verificationEnvironment(selectedPaths, delivery);
  } catch {
    return undefined;
  }

  const result = await executeVerificationCheck(check, repositoryRoot, environment, check.timeoutMs, {
    entryPath,
    reportNotApplicable: true,
  });
  signal?.throwIfAborted();
  if (result?.status !== "N/A") return undefined;

  return { id: check.id, status: "SUPPRESSED", summary: result.summary };
}

export async function runAutomaticVerification({
  cwd,
  changedPaths,
  packageDirectory,
  repositoryRoot = cwd,
  maxSourceBytes,
  lintBudgetMs,
  delivery,
  renames,
  viewedPaths,
  tipReviewTarget,
  priorEvidenceTarget,
  workLevel = "normal",
  full = false,
  fastOnly = false,
  reuseExisting = false,
  fresh = false,
  selectionReason = "automatic-normal",
  waiver,
  publishResult,
}) {
  if (lintBudgetMs !== undefined) {
    validateProjectLintBudget(lintBudgetMs);
  }

  const {
    results,
    selections,
    packageDirectory: selectedDirectory,
  } = await discoverAutomaticVerification({
    repositoryRoot,
    changedPaths,
    packageDirectory,
    workLevel,
    isDelivery: Boolean(delivery),
    reviewScope: delivery?.reviewScope,
    viewedPaths,
    fastOnly,
  });
  const automaticScope = delivery
    ? {
        packageDirectory: selectedDirectory,
        delivery,
        ...(tipReviewTarget ? { tipReviewTarget } : {}),
        ...(priorEvidenceTarget ? { priorEvidenceTarget } : {}),
        ...(workLevel === "quick-tweak" ? { workLevel } : {}),
      }
    : undefined;
  const hunkScoped = delivery?.reviewScope !== undefined;
  let sourceByteLimit = maxSourceBytes;
  if (hunkScoped && sourceByteLimit === undefined) {
    sourceByteLimit = AUTOMATIC_SOURCE_RECOVERY.maxSourceBytes;
  }
  const sourceRecovery = hunkScoped || maxSourceBytes === undefined ? AUTOMATIC_SOURCE_RECOVERY : undefined;
  const tipApplicabilityPath =
    !full &&
    workLevel === "normal" &&
    delivery?.reviewScope === "commit" &&
    !results.some((result) => result.status === "BLOCKED")
      ? delivery.singleModifiedTipPath
      : undefined;

  for (const { check, matches, skippedResults, viewedPaths: skippedViewedPaths, hasRequiredMatch } of selections) {
    if (check.id === waiver?.id) {
      results.push(waivedVerificationResult(waiver));
      continue;
    }

    results.push(...skippedResults);
    if (matches.length === 0) continue;
    const selectedPaths = matches.map((match) => match.path);
    const scope = verificationScope(
      repositoryRoot,
      selectedPaths,
      delivery,
      check.mode === "agentic" ? "semantic-findings" : "provider-owned",
    );
    let executableScope;
    if (check.mode !== "agentic") {
      try {
        const freshness = await captureVerificationFreshness(scope, { delivery, renames });
        executableScope = { scope, freshness };
      } catch (error) {
        if (error instanceof ObsoleteVerificationSource) {
          results.push(obsoleteVerificationResult(check.id));
        } else {
          results.push({
            ...blocked(check.id, "Could not snapshot selected verification inputs", error.message),
            matches,
            scope,
          });
        }
        continue;
      }
    }
    if (
      check.tipApplicabilityPath &&
      !hasRequiredMatch &&
      selectedPaths.length === 1 &&
      selectedPaths[0] === tipApplicabilityPath
    ) {
      const suppression = await suppressInapplicableTipCheck(check, repositoryRoot, selectedPaths, delivery);
      const current = await settleExecutableResult(suppression ?? { id: check.id }, executableScope);
      if (current.stale) {
        results.push(current);
        continue;
      }
      if (suppression) {
        results.push({
          ...current,
          matches,
          scope: current.scope ?? verificationScope(repositoryRoot, selectedPaths, delivery, "provider-owned"),
        });
        continue;
      }
    }

    const projectLint = isInstalledProjectLint(check, selectedDirectory);
    let selectedAutomaticScope = automaticScope;
    if (skippedViewedPaths) {
      selectedAutomaticScope = { ...automaticScope, viewedPaths: skippedViewedPaths };
    }

    const result = await runVerificationCheckWithRoot(
      check,
      executableScope ? repositoryRoot : cwd,
      selectedPaths,
      repositoryRoot,
      sourceByteLimit,
      {
        automaticScope: selectedAutomaticScope,
        executableScope,
        sourceRecovery,
        reuseExisting,
        fresh,
        selectionReason,
        lintBudgetMs: projectLint ? lintBudgetMs : undefined,
        hardTimeout: fastOnly && !hasRequiredMatch,
      },
    );
    if (!result) continue;
    if (result.stale) {
      results.push(result);
      continue;
    }
    if (projectLint) {
      result.lintBudgetMs = lintBudgetMs ?? DEFAULT_PROJECT_LINT_BUDGET_MS;
    }
    const settled = { ...result, matches, scope: result.scope ?? scope };
    if (publishResult && settled.freshness && ["FAIL", "BLOCKED"].includes(settled.status)) {
      const current = await revalidateVerificationResult(settled);
      results.push(current);
      if (current === settled) await publishResult(current);
    } else {
      results.push(settled);
    }
  }
  const reported = reportWaivedGate(results, waiver);
  if (
    delivery?.reviewScope === "final" &&
    reported.every(({ status }) => status === "SUPPRESSED" || status === "N/A")
  ) {
    const id = "verifier:final-review";
    const scope = verificationScope(repositoryRoot, changedPaths, delivery, "provider-owned");
    const result = {
      ...blocked(id, "No assessable checks for this final review"),
      scope,
      evidence: reported.length
        ? "Every selected check was suppressed or not applicable. No cumulative verdict was produced."
        : "No checks matched the captured changes. No cumulative verdict was produced.",
      nextCheck:
        "If a positive verdict is required, run an applicable cumulative assessment or use the governing policy's explicit waiver process.",
    };
    try {
      result.freshness = await captureVerificationFreshness(scope, { delivery, renames });
      reported.push(result);
    } catch (error) {
      if (error instanceof ObsoleteVerificationSource) reported.push(obsoleteVerificationResult(id));
      else reported.push({ ...blocked(id, "Could not snapshot final review inputs", error.message), scope });
    }
  }
  return revalidateVerificationResults(reported);
}

export async function runAutomaticVerificationForPaths({
  cwd,
  changedPaths = [],
  baseRef,
  reviewScope,
  githubPr,
  tipTargetBranch,
  priorReview,
  wholeFilePaths = [],
  packageDirectory,
  maxSourceBytes,
  lintBudgetMs,
  workLevel,
  full,
  fastOnly,
  reuseExisting,
  fresh,
  selectionReason,
  waiver,
  publishResult,
}) {
  if (reviewScope !== undefined && baseRef === undefined) {
    return [
      automaticSelectionBlocker(
        waiver,
        "Could not inspect base changes",
        "A delivery review scope requires the actual PR/MR base.",
      ),
    ];
  }

  const root = await projectRepositoryRoot(cwd);
  if (root.error) {
    if (baseRef !== undefined) return [automaticSelectionBlocker(waiver, "Could not inspect base changes", root.error)];
    const { checks } = await discoverVerificationChecks({ packageDirectory });
    if (!checks.some((check) => check.pathTriggers)) return [];
    return [automaticSelectionBlocker(waiver, "Could not inspect changed paths", root.error)];
  }
  let delivery;
  if (baseRef !== undefined) {
    try {
      delivery = await captureDeliveryScope({
        repositoryRoot: root.repositoryRoot,
        baseRef,
        reviewScope,
        candidatePaths: changedPaths.map((path) => projectPath(path, "changed path")),
        wholeFilePaths: wholeFilePaths.map((path) => projectPath(path, "whole-file path")),
      });
      changedPaths = delivery.changedPaths;
    } catch (error) {
      return [automaticSelectionBlocker(waiver, "Could not inspect base changes", error.message)];
    }
  }
  let viewedPaths;
  if (githubPr && delivery?.reviewScope === "commit" && (workLevel === undefined || workLevel === "normal")) {
    const paths = await readViewedPaths(root.repositoryRoot, githubPr, delivery);
    if (paths.length) viewedPaths = new Set(paths);
  }
  let tipReviewTarget;
  if (githubPr && tipTargetBranch && delivery?.reviewScope === "commit") {
    try {
      tipReviewTarget = await confirmFreshReviewerTarget({
        cwd: root.repositoryRoot,
        delivery,
        pullRequest: githubPr,
        targetBranch: tipTargetBranch,
      });
    } catch (error) {
      const id = "verifier:pr-eligibility";
      const result =
        waiver?.id === id
          ? waivedVerificationResult(waiver)
          : blocked(id, "Could not confirm GitHub tip review", error.message);
      return [result];
    }

    // The confirmed target and revisions, not the local ref spelling, identify the review.
    delivery.baseRef = delivery.baseCommit;
  }

  let priorEvidenceTarget;
  if (delivery?.reviewScope === "final" && priorReview?.pullRequest.startsWith("https://github.com/")) {
    try {
      const { url, targetBranch } = await confirmFreshReviewerTarget({
        cwd: root.repositoryRoot,
        delivery,
        ...priorReview,
      });
      priorEvidenceTarget = { url, targetBranch };
    } catch {
      // Without confirmed identity, prepare the full current evidence instead.
    }
  }
  return runAutomaticVerification({
    cwd,
    changedPaths,
    packageDirectory,
    repositoryRoot: root.repositoryRoot,
    maxSourceBytes,
    lintBudgetMs,
    delivery,
    viewedPaths,
    tipReviewTarget,
    priorEvidenceTarget,
    workLevel,
    full,
    fastOnly,
    reuseExisting,
    fresh,
    selectionReason,
    waiver,
    publishResult,
  });
}

export async function runCurrentAutomaticVerification({
  cwd,
  packageDirectory,
  maxSourceBytes,
  lintBudgetMs,
  workLevel,
  reuseExisting,
  selectionReason,
  waiver,
  publishResult,
}) {
  const changeSet = await changedProjectPaths(cwd);
  if (changeSet.error) {
    const { checks } = await discoverVerificationChecks({ packageDirectory });
    if (!checks.some((check) => check.pathTriggers)) return [];
    return [automaticSelectionBlocker(waiver, "Could not inspect changed paths", changeSet.error)];
  }
  if (changeSet.paths.length === 0) return [];

  return runAutomaticVerification({
    cwd,
    changedPaths: changeSet.paths,
    renames: changeSet.renames,
    packageDirectory,
    repositoryRoot: changeSet.repositoryRoot,
    maxSourceBytes,
    lintBudgetMs,
    workLevel,
    reuseExisting,
    selectionReason,
    waiver,
    publishResult,
  });
}

function automaticSelectionBlocker(waiver, summary, evidence) {
  const id = "verifier:auto-selection";
  if (waiver?.id === id) return waivedVerificationResult(waiver);

  return blocked(id, summary, evidence);
}

async function projectRepositoryRoot(cwd) {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      maxBuffer: MAX_OUTPUT_BYTES,
    });
    return { repositoryRoot: stdout.trim() };
  } catch (error) {
    return { error: error.message };
  }
}

export async function changedProjectPaths(cwd) {
  const root = await projectRepositoryRoot(cwd);
  if (root.error) return root;
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", root.repositoryRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      {
        maxBuffer: MAX_OUTPUT_BYTES,
      },
    );
    const entries = stdout.split("\0");
    const paths = new Set();
    const renames = [];
    for (let index = 0; index < entries.length - 1; index += 1) {
      const entry = entries[index];
      const status = entry.slice(0, 2);
      const path = entry.slice(3);
      paths.add(path);
      if (status.includes("R") || status.includes("C")) {
        const source = entries[++index];
        paths.add(source);
        if (status.includes("R")) renames.push({ from: source, to: path });
      }
    }
    return { repositoryRoot: root.repositoryRoot, paths: [...paths].filter(Boolean), renames };
  } catch (error) {
    return { error: error.message };
  }
}
