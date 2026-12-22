import { collectionInventory } from "#root/omp-plugin/collection-inventory.js";
import { discoverAutomaticVerification } from "#root/omp-plugin/verification-catalog.js";
import { withinTier } from "#root/omp-plugin/verification-tier.js";

export async function collectionPlan({ cwd, target, repo, rule, tier, packageDirectory }, onCollection) {
  const inventory = await collectionInventory({ cwd, target, repo }, onCollection);
  if (!inventory) return undefined;

  const plan = { ...inventory, units: [] };
  if (inventory.unavailable) return plan;

  const { repositoryRoot, paths, results } = inventory;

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
  if (unit === "repository") {
    if (withinConfiguredTier || hasRequiredMatch) {
      plan.units.push({ check, paths: plan.paths, unit, hasRequiredMatch });
    } else {
      plan.results.push({
        id: check.id,
        status: "SUPPRESSED",
        summary: `Not run at the ${options.tier} tier`,
        matches,
      });
    }
    return;
  }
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

  if (unit === "file") {
    for (const path of runnablePaths.sort()) {
      plan.units.push({ check, paths: [path], unit, hasRequiredMatch: requiredPaths?.has(path) ?? false });
    }
  } else {
    plan.units.push({ check, paths: runnablePaths.sort(), unit, hasRequiredMatch });
  }
}
