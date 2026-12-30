import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { codeFile } from "#root/omp-plugin/semantic-source-candidates.js";
import {
  deletedProjectSource,
  MAX_FILE_EVIDENCE_BYTES,
  MAX_INVENTORY_FILE_BYTES,
  readDeliveryProjectText,
} from "#root/omp-plugin/semantic-project-source.js";

// Only the explicitly addressed first line may leave the primary conversation.
export async function editBaseline(root, before, event, maxPaths, tier) {
  if (event.reason !== "prompt" || typeof event.prompt !== "string") return;
  const intent = /^Verifier intent:[ \t]*([^\r\n]+)/.exec(event.prompt)?.[1].trim();
  if (!intent) return;

  // Even a Git-clean checkout may differ from its blob after smudge or EOL conversion.
  const tracked = gitFields(await deliveryGit(root, ["ls-files", "--cached", "-z"]));
  const baseline = { intent };
  if (tier === "quality") {
    baseline.readability = await readabilityBaseline(root, before, tracked);
  }
  const files = new Map();
  for (const path of [...before.paths.keys(), ...tracked]) {
    if (files.has(path) || !configurationPath(path)) continue;
    if (files.size === maxPaths) return { ...baseline, unavailable: true, maxPaths };
    const file = await readDeliveryProjectText(root, path, MAX_FILE_EVIDENCE_BYTES);
    files.set(path, file.missing ? null : file.content);
  }
  return { ...baseline, files };
}

async function readabilityBaseline(root, before, tracked) {
  const drafts = new Map();
  let remaining = MAX_INVENTORY_FILE_BYTES;
  for (const path of before.paths.keys()) {
    if (!codeFile(path)) continue;
    const file = await readDeliveryProjectText(root, path, remaining);
    if (file.missing) {
      drafts.set(path, null);
    } else {
      drafts.set(path, file.content);
      remaining -= file.size ?? 0;
    }
  }
  // Clean paths use the starting commit, not the potentially replaced index at settlement.
  const indexed = new Set(tracked);
  return async function startingSource(path) {
    if (drafts.has(path)) return drafts.get(path);
    if (!indexed.has(path)) return null;
    if (!before.head) return;
    const delivery = { mergeBaseCommit: before.head };
    const source = await deletedProjectSource(root, path, MAX_INVENTORY_FILE_BYTES, { delivery });
    return source?.content;
  };
}

function configurationPath(path) {
  return /\.ya?ml$/.test(path) || path === "omp-plugins.json";
}

export async function addEditEvidence(payload, baseline) {
  const readability = payload.check.id === "marlens-rules:scoped-readability";
  if (readability) {
    if (!baseline?.readability) return;
  } else if (payload.check.id !== "marlens-rules:configuration-intent-alignment") {
    return;
  }
  if (!baseline) {
    payload.missingContext.push("Configuration review needs an explicit turn intent and baseline");
    return {
      nextCheck: "Start the edit prompt with 'Verifier intent: …' or review the comparison explicitly with a handoff.",
    };
  }
  const { context, missingContext } = payload;
  if (missingContext.length) return;
  if (!readability && baseline.unavailable) {
    missingContext.push(
      `Configuration baseline exceeds ${baseline.maxPaths} paths. A new pre-edit snapshot is required.`,
    );
    return { needsBaseline: true, nextCheck: "Review the complete comparison explicitly with a handoff." };
  }
  const comparison = [];
  let remaining = MAX_INVENTORY_FILE_BYTES;
  for (const path of context.changedPaths) {
    const after = context.changedCode.find((record) => record.path === path);
    let before;
    if (readability) {
      before = await baseline.readability(path);
      if (typeof before === "string") {
        remaining -= Buffer.byteLength(before);
      }
    } else {
      before = baseline.files.has(path) ? baseline.files.get(path) : null;
    }
    if (
      remaining < 0 ||
      !(readability ? codeFile(path) : configurationPath(path)) ||
      before === undefined ||
      !after ||
      after.partial ||
      typeof after.content !== "string" ||
      (after.state === "deleted" && before !== after.content)
    ) {
      const kind = readability ? "readability" : "configuration";
      missingContext.push(`Incomplete ${kind} comparison for ${path}`);
      return { nextCheck: "Review the complete comparison explicitly with a handoff." };
    }
    if (after.state === "present") {
      if (before === null) comparison.push({ path, state: "absent" });
      else comparison.push({ path, state: "deleted", source: "changed-code", content: before });
    } else {
      comparison.push({ path, state: "absent-after" });
    }
  }
  context.editComparison = { intent: baseline.intent };
  if (readability) {
    context.editComparison.baseline = "Starting draft for dirty paths; starting Git commit for clean paths.";
  }
  context.changedCode.push(...comparison);
  return {
    instructions:
      "Compare changedCode before (deleted) and after (present) against editComparison.intent. Absent means a new file; absent-after means removal. Include state in each source citation. Block if intent is unclear.",
  };
}
