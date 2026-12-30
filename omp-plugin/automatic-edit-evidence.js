import { configurationBaseline, configurationComparison } from "#root/omp-plugin/automatic-configuration-baseline.js";
import { readabilityBaseline, readabilityComparison } from "#root/omp-plugin/automatic-readability-baseline.js";
import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";

// Only the explicitly addressed first line may leave the primary conversation.
export async function editBaseline(root, before, event, maxPaths, tier) {
  if (event.reason !== "prompt" || typeof event.prompt !== "string") return;
  const intent = /^Verifier intent:[ \t]*([^\r\n]+)/.exec(event.prompt)?.[1].trim();
  if (!intent) return;

  const tracked = gitFields(await deliveryGit(root, ["ls-files", "--cached", "-z"]));
  const baseline = { intent };
  if (tier === "quality") {
    baseline.readability = await readabilityBaseline(root, before, tracked);
  }
  baseline.configuration = await configurationBaseline(root, before, tracked, maxPaths);
  return baseline;
}

export async function editComparison(checkId, paths, baseline) {
  let comparison;
  if (checkId === "marlens-rules:scoped-readability") {
    comparison = await readabilityComparison(baseline?.readability, paths);
  } else if (checkId === "marlens-rules:configuration-intent-alignment") {
    comparison = configurationComparison(baseline?.configuration, paths);
  }
  if (!comparison?.sources) return comparison;

  const changedCode = [];
  for (const [path, content] of comparison.sources) {
    if (content === null) {
      changedCode.push({ path, state: "absent" });
    } else {
      changedCode.push({ path, state: "deleted", source: "changed-code", content });
    }
  }
  const details = { intent: baseline.intent };
  if (comparison.baseline) {
    details.baseline = comparison.baseline;
  }
  return { kind: comparison.kind, details, previousContext: { changedCode } };
}

export function addEditEvidence(payload, comparison) {
  if (!comparison) return;

  const { context, missingContext } = payload;
  const nextCheck = comparison.nextCheck ?? "Review the complete comparison explicitly with a handoff.";
  if (comparison.missing) {
    missingContext.unshift(comparison.missing);
    return { nextCheck, needsBaseline: comparison.needsBaseline };
  }
  if (missingContext.length) return;

  const records = [];
  for (const before of comparison.previousContext.changedCode) {
    const { path } = before;
    const after = context.changedCode.find((record) => record.path === path);
    if (
      !after ||
      after.partial ||
      typeof after.content !== "string" ||
      (after.state === "deleted" && before.content !== after.content)
    ) {
      missingContext.push(`Incomplete ${comparison.kind} comparison for ${path}`);
      return { nextCheck };
    }
    if (after.state === "present") {
      records.push(before);
    } else {
      records.push({ path, state: "absent-after" });
    }
  }
  context.editComparison = comparison.details;
  context.changedCode.push(...records);
  return {
    instructions:
      "Compare changedCode before (deleted) and after (present) against editComparison.intent. Absent means a new file; absent-after means removal. Include state in each source citation. Block if intent is unclear.",
  };
}
