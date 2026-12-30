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

// Only already captured drafts can replace Git's deletion evidence.
export function priorDraftContext(checkId, paths, baseline) {
  if (checkId !== "marlens-rules:scoped-readability" || !baseline?.readability) return;

  const changedCode = [];
  for (const path of paths) {
    const content = baseline.readability.draft(path);
    if (typeof content === "string") {
      changedCode.push({ path, content });
    }
  }
  return { changedCode };
}

export async function addEditEvidence(payload, baseline) {
  const { context, missingContext } = payload;
  if (missingContext.length) return;

  const checkId = payload.check.id;
  const paths = context.changedPaths;
  let comparison;
  if (checkId === "marlens-rules:scoped-readability") {
    comparison = readabilityComparison(baseline?.readability);
  } else if (checkId === "marlens-rules:configuration-intent-alignment") {
    comparison = configurationComparison(baseline?.configuration);
  }
  if (!comparison) return;

  const nextCheck = comparison.nextCheck ?? "Review the complete comparison explicitly with a handoff.";
  if (comparison.missing) {
    missingContext.push(comparison.missing);
    return { nextCheck, needsBaseline: comparison.needsBaseline };
  }

  const records = [];
  for (const path of paths) {
    const after = context.changedCode.find((record) => record.path === path);
    const content = await comparison.source(path);
    if (
      content === undefined ||
      !after ||
      after.partial ||
      typeof after.content !== "string" ||
      (after.state === "deleted" && content !== after.content)
    ) {
      missingContext.push(`Incomplete ${comparison.kind} comparison for ${path}`);
      return { nextCheck };
    }
    if (after.state === "deleted") {
      records.push({ path, state: "absent-after" });
    } else if (content === null) {
      records.push({ path, state: "absent" });
    } else {
      records.push({ path, state: "deleted", source: "changed-code", content });
    }
  }
  context.editComparison = { intent: baseline.intent };
  if (comparison.baseline) {
    context.editComparison.baseline = comparison.baseline;
  }
  context.changedCode = context.changedCode.concat(records);
  return {
    instructions:
      "Compare changedCode before (deleted) and after (present) against editComparison.intent. Absent means a new file; absent-after means removal. Include state in each source citation. Block if intent is unclear.",
  };
}
