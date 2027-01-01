import { access } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import packageManifest from "../package.json" with { type: "json" };
import { withinTier } from "#root/omp-plugin/verification-tier.js";
import { prepareSemanticEvaluation } from "#root/omp-plugin/semantic-evaluations.js";
import {
  availableTipApplicabilityPath,
  defaultPackageDirectory,
  discoverAutomaticVerification,
  discoverVerificationChecks,
  projectPath,
} from "#root/omp-plugin/verification-catalog.js";
import { DeliveryCaptureError } from "#root/omp-plugin/delivery-git.js";
import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { selectedFile } from "#root/omp-plugin/run-target.js";
import { readViewedPaths } from "#root/omp-plugin/github-viewed-paths.js";
import { confirmFreshReviewerTarget } from "#root/omp-plugin/fresh-reviewer-target.js";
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
  VerificationFreshnessPrerequisite,
  ObsoleteVerificationSource,
  obsoleteVerificationResult,
  revalidateVerificationResult,
  revalidateVerificationResults,
} from "#root/omp-plugin/verification-freshness.js";
import { currentVerificationRestart } from "#root/omp-plugin/verification-restart.js";
import { selectedGoModules } from "#root/omp-plugin/project-lint-discovery.js";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 64_000;
const MAX_COLLECTION_PATH_BYTES = 64 * 1024;
const MAX_FIELD_LENGTH = 4_000;
const STATUSES = new Set(["PASS", "FAIL", "BLOCKED", "ERROR"]);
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

export function selectedInputFailure(id, summary, error) {
  if (error instanceof VerificationFreshnessPrerequisite) {
    return blocked(id, summary, error.message);
  }
  return verificationError(id, summary, error.code);
}

function verificationError(id, summary, evidence) {
  return {
    id,
    status: "ERROR",
    summary,
    ...(evidence ? { evidence } : {}),
    nextCheck: `Inspect ${id} execution and rerun the same check.`,
  };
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
  if (output.length > MAX_OUTPUT_BYTES)
    return blocked(
      check.id,
      "Verification output exceeded the limit",
      "Reduce the provider output and rerun the check.",
    );

  let result;
  try {
    result = JSON.parse(output);
  } catch {
    return {
      id: check.id,
      status: "ERROR",
      summary: "Verification did not return one JSON result",
      evidence: output ? "Check stdout was not valid JSON." : "Check stdout was empty.",
      nextCheck: `Fix ${check.id} to write one JSON object with status and summary, then rerun that check.`,
    };
  }

  try {
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("result must be an object");
    const summary = validString(result.summary, "summary");
    const notApplicable = result.status === "N/A";
    if (notApplicable && !reportNotApplicable) return null;
    if (!notApplicable && !STATUSES.has(result.status)) {
      throw new Error("status must be PASS, FAIL, BLOCKED, ERROR, or N/A");
    }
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
            lintStatuses: result.lintStatuses,
          }
        : {}),
      ...(lintBudgetExhaustedMs !== undefined
        ? {
            lintBudgetExhaustedMs,
          }
        : {}),
    };
  } catch (error) {
    return verificationError(check.id, "Verification returned an invalid result", error.message);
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

function verificationEnvironment(changedPaths, delivery, lintRestartDirectory, freshness, pathBudget) {
  const environment = { ...process.env };
  delete environment.OMP_VERIFIER_CHANGED_PATHS;
  delete environment.OMP_VERIFIER_PR_SCOPE;
  delete environment.OMP_VERIFIER_LINT_RESTART_DIRECTORY;
  delete environment.OMP_VERIFIER_LINT_RESTART_SCOPE;
  delete environment.OMP_VERIFIER_LINT_CHANGED_FILES_ONLY;
  delete environment.OMP_VERIFIER_LINT_GO_MODULES;
  if (freshness?.goModules) {
    environment.OMP_VERIFIER_LINT_GO_MODULES = JSON.stringify(freshness.goModules);
  }
  if (lintRestartDirectory) {
    environment.OMP_VERIFIER_LINT_RESTART_DIRECTORY = lintRestartDirectory;
    if (freshness) environment.OMP_VERIFIER_LINT_RESTART_SCOPE = freshness.digest;
  }

  if (!changedPaths) {
    return environment;
  }

  environment.OMP_VERIFIER_CHANGED_PATHS = JSON.stringify(changedPaths);
  if (pathBudget !== undefined && Buffer.byteLength(environment.OMP_VERIFIER_CHANGED_PATHS) > pathBudget) {
    throw new Error(
      `${changedPaths.length} selected files exceed the ${pathBudget} byte path budget. Select a smaller directory.`,
    );
  }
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
  { automaticScope, sourceRecovery, reuseExisting, fresh, selectionReason, selectedFile, repositoryFile },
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
    selectedFile,
    repositoryFile,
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
    executableScope,
  } = {},
) {
  const args = [entryPath];
  if (lintBudgetMs !== undefined) {
    args.push(String(lintBudgetMs));
  }

  try {
    signal?.throwIfAborted();
    if (executableScope?.freshness.goModules) {
      const current = await settleExecutableResult({ id: check.id }, executableScope);
      signal?.throwIfAborted();
      if (current.stale) return current;
    }

    const { stdout, stderr } = await execFileAsync(NODE_RUNTIME, args, {
      cwd,
      env: environment,
      timeout: timeoutMs,
      killSignal: hardTimeout ? "SIGKILL" : "SIGTERM",
      maxBuffer: MAX_OUTPUT_BYTES,
      signal,
    });
    if (stderr) return verificationError(check.id, "Verification wrote to stderr");
    return resultFromOutput(check, stdout.trim(), { reportNotApplicable, executedEntryPath: entryPath });
  } catch (error) {
    signal?.throwIfAborted();

    if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return blocked(
        check.id,
        "Verification output exceeded the limit",
        "Reduce the provider output and rerun the check.",
      );
    }
    // execFile kills for maxBuffer or timeout; cancellation was handled above.
    if (error?.killed && timeoutMs > 0) {
      return markVerificationTimeout(verificationError(check.id, "Verification timed out"));
    }

    if (typeof error.code === "number") {
      if (!error.stderr && error.stdout?.trim()) {
        const result = resultFromOutput(check, error.stdout.trim(), { executedEntryPath: entryPath });
        if (result && result.status !== "PASS") return result;
      }
      return verificationError(check.id, `Verification exited with code ${error.code}`);
    }
    if (error.signal) {
      return verificationError(check.id, `Verification process terminated by ${error.signal}`);
    }
    return verificationError(check.id, "Verification could not run", error.code);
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
  const delivery = automaticScope?.delivery;
  let environment;
  try {
    environment = verificationEnvironment(
      changedPaths,
      delivery,
      isProjectLint ? restart?.directory : undefined,
      executableScope?.freshness,
      options.pathBudget,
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
        reportNotApplicable: options.reportNotApplicable,
        // Project lint uses SIGTERM to clean up its own linter process group.
        hardTimeout: hardTimeout && !isProjectLint,
        executableScope,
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

export async function runCollectionUnit({ check, paths, unit, hasRequiredMatch }, repositoryRoot, options) {
  const semantic = check.mode === "agentic";
  const scope = verificationScope(repositoryRoot, paths, undefined, semantic ? "semantic-findings" : "provider-owned");
  const executableScope = semantic
    ? undefined
    : { scope, freshness: await captureVerificationFreshness(scope, { collection: true }) };
  const result = await runVerificationCheckWithRoot(
    check,
    repositoryRoot,
    unit === "repository" ? undefined : paths,
    repositoryRoot,
    options.maxSourceBytes,
    {
      executableScope,
      commitFiles: true,
      pathBudget: MAX_COLLECTION_PATH_BYTES,
      reportNotApplicable: true,
      hardTimeout: options.tier !== "quality" && !hasRequiredMatch,
      selectedFile: semantic,
      repositoryFile: semantic,
      reuseExisting: true,
      fresh: options.fresh,
      selectionReason: "manual-automatic",
    },
  );
  return { ...result, scope: result.scope ?? scope };
}

export async function runVerificationCheck(check, cwd, changedPaths, maxSourceBytes) {
  return runVerificationCheckWithRoot(check, cwd, changedPaths, cwd, maxSourceBytes);
}

const automaticProjectChecks = packageManifest.omp.verifications.map((check) => ({
  ...check,
  entryPath: fileURLToPath(new URL(check.entry, new URL("../", import.meta.url))),
}));

export async function runAutomaticEditChecks(repositoryRoot, changedPaths, { tier, packageDirectory, signal }) {
  if (changedPaths.length === 0) return { results: [], selections: [] };
  const { results, selections, invalidPolicy } = await discoverAutomaticVerification({
    repositoryRoot,
    changedPaths,
    packageDirectory,
    includePathlessFileChecks: true,
    bundledChecks: automaticProjectChecks,
  });
  if (invalidPolicy) return { results, selections: [] };

  const runs = [];
  const reviews = [];
  for (const selection of selections) {
    const { check, matches } = selection;
    if (!matches.length || !withinTier(check, tier)) continue;
    if (check.mode === "agentic") {
      reviews.push(selection);
      continue;
    }
    const paths = matches.map(({ path }) => path);
    runs.push(runAutomaticEditCheck(check, repositoryRoot, paths, signal));
  }
  const completed = await Promise.all(runs);
  return { results: [...results, ...completed.filter(Boolean)], selections: reviews };
}

async function runAutomaticEditCheck(check, repositoryRoot, paths, signal) {
  const lint = check.id === "verifier:project-lint" && check.entryPath === BUNDLED_LINT_ENTRY_PATH;
  let executableScope;
  try {
    if (lint) {
      const goModules = await selectedGoModules(repositoryRoot, paths);
      if (goModules.length) {
        const scope = verificationScope(repositoryRoot, paths, undefined, "provider-owned");
        const freshness = await captureVerificationFreshness(scope, { goModules });
        executableScope = { scope, freshness };
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ObsoleteVerificationSource) return obsoleteVerificationResult(check.id);
    const failure = blocked(check.id, "Could not snapshot selected verification inputs", error.message);
    const scope = verificationScope(repositoryRoot, paths, undefined, "provider-owned");
    return { ...failure, label: check.label, scope };
  }

  const environment = verificationEnvironment(paths, undefined, undefined, executableScope?.freshness);
  if (lint) {
    environment.OMP_VERIFIER_LINT_CHANGED_FILES_ONLY = "1";
  }
  const result = await executeVerificationCheck(check, repositoryRoot, environment, check.timeoutMs, {
    hardTimeout: !lint,
    signal,
    executableScope,
  });
  const current = await settleExecutableResult(result, executableScope);
  if (current) {
    current.label = check.label;
  }
  return current;
}

async function resolveRunScope(cwd, target) {
  if (target === undefined) {
    const workspace = await changedProjectPaths(cwd);
    if (workspace.error) throw new Error(workspace.error);
    if (workspace.paths.length) {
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

export async function runInstalledVerificationChecks({
  cwd,
  packageDirectory,
  maxSourceBytes,
  tier,
  reportLabels,
  fresh,
  target,
  model,
  rule,
}) {
  let source;
  try {
    source = await resolveRunScope(cwd, target);
  } catch (error) {
    if (error instanceof DeliveryCaptureError) {
      return [verificationError("verifier:target", "Could not capture verification target", error.message)];
    }
    return [blocked("verifier:target", "Could not resolve verification target", error.message)];
  }
  const { repositoryRoot, changedPaths, delivery, renames } = source;
  const { deletedPaths = [], headCommit } = delivery ?? {};
  const installedPackages = resolve(defaultPackageDirectory());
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
      if (delivery && !hunkScoped && check.executionScope !== "changed-files") {
        const summary = "Provider has not declared changed-file or changed-line execution";
        return [
          ...skippedResults,
          { id: check.id, status: hasRequiredMatch ? "BLOCKED" : "SUPPRESSED", summary, scope },
        ];
      }
      if (!hasRequiredMatch && !withinTier(check, tier)) {
        return [
          ...skippedResults,
          { id: check.id, status: "SUPPRESSED", summary: `Not run at the ${tier} tier`, scope },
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
        let executableScope;
        if (check.mode !== "agentic") {
          let goModules;
          if (!delivery && isInstalledProjectLint(check, installedPackages)) {
            goModules = await selectedGoModules(repositoryRoot, paths);
          }
          const freshness = await captureVerificationFreshness(scope, { delivery, renames, goModules });
          executableScope = { scope, freshness };
        }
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
            selectedFile: typeof target === "string",
          },
        );
        return result ? [...skippedResults, { ...result, scope: result.scope ?? scope }] : skippedResults;
      } catch (error) {
        if (error instanceof ObsoleteVerificationSource)
          return [...skippedResults, obsoleteVerificationResult(check.id)];
        verificationCancellationSignal()?.throwIfAborted();
        return [
          ...skippedResults,
          { ...selectedInputFailure(check.id, "Could not verify selected inputs", error), scope },
        ];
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
  full = false,
  reuseExisting = false,
  fresh = false,
  selectionReason = "automatic-normal",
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
    isDelivery: Boolean(delivery),
    reviewScope: delivery?.reviewScope,
    viewedPaths,
  });
  const automaticScope = delivery
    ? {
        packageDirectory: selectedDirectory,
        delivery,
        ...(tipReviewTarget ? { tipReviewTarget } : {}),
        ...(priorEvidenceTarget ? { priorEvidenceTarget } : {}),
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
    delivery?.reviewScope === "commit" &&
    !results.some(({ status }) => status === "BLOCKED" || status === "ERROR")
      ? delivery.singleModifiedTipPath
      : undefined;

  for (const { check, matches, skippedResults, viewedPaths: skippedViewedPaths, hasRequiredMatch } of selections) {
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
            ...selectedInputFailure(check.id, "Could not snapshot selected verification inputs", error),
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
    if (publishResult && settled.freshness && ["FAIL", "BLOCKED", "ERROR"].includes(settled.status)) {
      const current = await revalidateVerificationResult(settled);
      results.push(current);
      if (current === settled) await publishResult(current);
    } else {
      results.push(settled);
    }
  }
  if (delivery?.reviewScope === "final" && results.every(({ status }) => status === "SUPPRESSED" || status === "N/A")) {
    const id = "verifier:final-review";
    const scope = verificationScope(repositoryRoot, changedPaths, delivery, "provider-owned");
    const result = {
      ...blocked(id, "No assessable checks for this final review"),
      scope,
      evidence: results.length
        ? "Every selected check was suppressed or not applicable. No cumulative verdict was produced."
        : "No checks matched the captured changes. No cumulative verdict was produced.",
      nextCheck:
        "If a positive verdict is required, run an applicable cumulative assessment or use the governing policy's explicit waiver process.",
    };
    try {
      result.freshness = await captureVerificationFreshness(scope, { delivery, renames });
      results.push(result);
    } catch (error) {
      if (error instanceof ObsoleteVerificationSource) {
        results.push(obsoleteVerificationResult(id));
      } else {
        results.push({ ...selectedInputFailure(id, "Could not snapshot final review inputs", error), scope });
      }
    }
  }
  return revalidateVerificationResults(results);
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
  full,
  reuseExisting,
  fresh,
  selectionReason,
  publishResult,
}) {
  if (reviewScope !== undefined && baseRef === undefined) {
    return [
      automaticSelectionBlocker(
        "Could not inspect base changes",
        "A delivery review scope requires the actual PR/MR base.",
      ),
    ];
  }

  const root = await projectRepositoryRoot(cwd);
  if (root.error) {
    if (baseRef !== undefined) return [automaticSelectionBlocker("Could not inspect base changes", root.error)];
    const { checks } = await discoverVerificationChecks({ packageDirectory });
    if (!checks.some((check) => check.pathTriggers)) return [];
    return [automaticSelectionBlocker("Could not inspect changed paths", root.error)];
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
      if (error instanceof DeliveryCaptureError) {
        return [verificationError("verifier:auto-selection", "Could not capture base changes", error.message)];
      }
      return [automaticSelectionBlocker("Could not inspect base changes", error.message)];
    }
  }
  let viewedPaths;
  if (githubPr && delivery?.reviewScope === "commit") {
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
      return [blocked("verifier:pr-eligibility", "Could not confirm GitHub tip review", error.message)];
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
    full,
    reuseExisting,
    fresh,
    selectionReason,
    publishResult,
  });
}

export async function runCurrentAutomaticVerification({
  cwd,
  packageDirectory,
  maxSourceBytes,
  lintBudgetMs,
  reuseExisting,
  selectionReason,
  publishResult,
}) {
  const changeSet = await changedProjectPaths(cwd);
  if (changeSet.error) {
    const { checks } = await discoverVerificationChecks({ packageDirectory });
    if (!checks.some((check) => check.pathTriggers)) return [];
    return [automaticSelectionBlocker("Could not inspect changed paths", changeSet.error)];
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
    reuseExisting,
    selectionReason,
    publishResult,
  });
}

function automaticSelectionBlocker(summary, evidence) {
  const id = "verifier:auto-selection";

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
