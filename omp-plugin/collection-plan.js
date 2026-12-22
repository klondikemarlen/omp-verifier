import { lstat, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { isCommitRunTarget } from "#root/omp-plugin/run-target.js";
import { discoverAutomaticVerification, projectPath } from "#root/omp-plugin/verification-catalog.js";
import { withinTier } from "#root/omp-plugin/verification-tier.js";

// A files provider receives its complete selection in one environment variable.
const MAX_PATH_ENV_BYTES = 64 * 1024;

export async function collectionPlan({ cwd, target, repo, rule, tier, packageDirectory }) {
  if (repo && target !== undefined) throw new Error("Use either --repo or a run target, not both");
  if (!repo && !(await isDirectoryTarget(cwd, target))) return undefined;
  const directory = repo ? undefined : resolve(cwd, target);

  const repositoryRoot = await realpath((await deliveryGit(cwd, ["rev-parse", "--show-toplevel"])).replace(/\n$/, ""));
  let directoryPath;
  let label = "Repository";
  if (directory) {
    directoryPath = relative(repositoryRoot, directory).split(sep).join("/");
    if (
      (directoryPath && projectPath(directoryPath, "Directory target") !== directoryPath) ||
      directoryPath.split("/").includes(".git") ||
      (await realpath(directory)) !== directory
    ) {
      throw new Error("Choose a directory inside this checkout, without symbolic links");
    }

    label = directoryPath || ".";
  }

  const { tracked, paths, results } = await trackedInventory(repositoryRoot, directoryPath);
  const plan = {
    repositoryRoot,
    target: label,
    tracked,
    paths,
    results,
    units: [],
  };

  const incompleteInventory = results.some(({ status }) => status === "BLOCKED");
  const {
    collectionChecks,
    selections,
    suppressedCheckIds,
    results: discoveryResults,
    invalidPolicy,
  } = await discoverAutomaticVerification({
    repositoryRoot,
    changedPaths: paths,
    packageDirectory,
    rule,
    collection: true,
  });
  results.push(...discoveryResults.sort(compareRuleIds));
  if (invalidPolicy || !collectionChecks) return plan;

  const selectionById = new Map(selections.map((selection) => [selection.check.id, selection]));
  for (const check of collectionChecks.sort(compareRules)) {
    const selection = selectionById.get(check.id);
    if (!selection) {
      results.push({
        id: check.id,
        status: "N/A",
        summary: "No tracked regular files match this check in the selected scope",
      });
      continue;
    }

    results.push(...selection.skippedResults);
    if (!selection.matches.length) continue;

    appendRuleUnits(plan, check, selection, {
      repo,
      rule,
      tier,
      incompleteInventory,
      hasSuppression: suppressedCheckIds.has(check.id),
    });
  }
  return plan;
}

export async function isDirectoryTarget(cwd, target) {
  if (typeof target !== "string" || !target || isCommitRunTarget(target)) return false;
  try {
    return (await lstat(resolve(cwd, target))).isDirectory();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

async function trackedInventory(root, directoryPath) {
  const args = ["ls-files", "--cached", "--stage", "-z", "--"];
  if (directoryPath) args.push(directoryPath);

  const indexByPath = new Map();
  for (const record of gitFields(await deliveryGit(root, args))) {
    const tab = record.indexOf("\t");
    const [mode, , stage] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    if (stage !== "0") {
      indexByPath.set(path, "unmerged");
    } else if (!indexByPath.has(path)) {
      indexByPath.set(path, mode);
    }
  }

  const paths = [];
  const results = [];
  for (const path of Array.from(indexByPath.keys()).sort()) {
    const mode = indexByPath.get(path);
    const issue = await trackedPathIssue(root, path, mode);
    if (issue) {
      results.push({
        id: "verifier:target",
        ...issue,
        evidence: JSON.stringify(path),
      });
    } else {
      paths.push(path);
    }
  }

  return { tracked: indexByPath.size, paths, results };
}

async function trackedPathIssue(root, path, mode) {
  if (mode === "120000") return { status: "N/A", summary: "Skipped tracked symbolic link" };
  if (mode === "160000") return { status: "N/A", summary: "Skipped tracked submodule" };
  if (mode === "unmerged") return { status: "BLOCKED", summary: "Tracked path has unresolved index entries" };

  const file = resolve(root, path);
  try {
    if (
      projectPath(path, "Tracked path") !== path ||
      path.split("/").includes(".git") ||
      !(await lstat(file)).isFile() ||
      (await realpath(file)) !== file
    ) {
      return { status: "BLOCKED", summary: "Tracked path is not a regular working file without symbolic links" };
    }
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return { status: "BLOCKED", summary: "Tracked file is missing from the working tree" };
    }
    return { status: "BLOCKED", summary: `Could not inventory tracked file: ${error.message}` };
  }
}

function compareRuleIds(left, right) {
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

function compareRules(left, right) {
  const executionOrder = Number(left.mode === "agentic") - Number(right.mode === "agentic");
  return executionOrder || compareRuleIds(left, right);
}

function repositoryScope(check) {
  if (check.repositoryScope) return check.repositoryScope;
  if (check.mode === "agentic") return "file";
  if (check.executionScope === "changed-lines") return "diff";
  if (check.executionScope === "changed-files" || check.pathTriggers) return "files";

  return "repository";
}

function unavailableRuleScope(check, unit, { repo, incompleteInventory, hasSuppression }) {
  if (check.mode === "agentic" && (unit === "files" || unit === "repository")) {
    return { status: "BLOCKED", summary: `Agentic check does not support ${unit} collection scope` };
  }
  if (unit === "diff") return { summary: "Diff-only provider requires a commit comparison" };
  if (unit !== "repository") return undefined;
  if (!repo) return { summary: "Repository-only provider cannot run for a directory" };
  if (hasSuppression) return { summary: "Repository-only provider cannot honor path suppressions" };
  if (incompleteInventory) {
    return { status: "BLOCKED", summary: "Repository-only provider requires a complete tracked file inventory" };
  }
}

function appendRuleUnits(plan, check, { matches, requiredPaths }, options) {
  const unit = repositoryScope(check);
  const hasRequiredMatch = Boolean(requiredPaths?.size);
  const unavailable = unavailableRuleScope(check, unit, options);
  if (unavailable) {
    const status = options.rule || hasRequiredMatch ? "BLOCKED" : "SUPPRESSED";
    plan.results.push({ id: check.id, status, ...unavailable, matches });
    return;
  }

  const withinConfiguredTier = withinTier(check, options.tier);
  const runnablePaths = [];
  const tierSkips = [];
  for (const match of matches) {
    if (withinConfiguredTier || requiredPaths?.has(match.path)) {
      runnablePaths.push(match.path);
    } else {
      tierSkips.push(match);
    }
  }
  if (tierSkips.length) {
    plan.results.push({
      id: check.id,
      status: "SUPPRESSED",
      summary: `Not run at the ${options.tier} tier`,
      matches: tierSkips,
    });
  }
  if (!runnablePaths.length) return;

  if (unit === "repository") {
    plan.units.push({ check, paths: plan.paths, unit, hasRequiredMatch });
  } else if (unit === "file") {
    for (const path of runnablePaths.sort()) {
      plan.units.push({ check, paths: [path], unit, hasRequiredMatch: requiredPaths?.has(path) ?? false });
    }
  } else if (pathEnvironmentFits(runnablePaths)) {
    plan.units.push({ check, paths: runnablePaths.sort(), unit, hasRequiredMatch });
  } else {
    plan.results.push({
      id: check.id,
      status: "BLOCKED",
      summary: "Provider's complete path selection exceeds the executable environment limit",
      evidence: `${runnablePaths.length} selected files exceed the ${MAX_PATH_ENV_BYTES} byte path budget. Select a smaller directory.`,
    });
  }
}

function pathEnvironmentFits(paths) {
  let bytes = 2;
  for (const path of paths) {
    bytes += Buffer.byteLength(JSON.stringify(path)) + 1;
    if (bytes > MAX_PATH_ENV_BYTES) return false;
  }
  return true;
}
