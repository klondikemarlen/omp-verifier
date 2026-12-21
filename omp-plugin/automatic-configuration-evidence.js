import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { MAX_FILE_EVIDENCE_BYTES, readDeliveryProjectText } from "#root/omp-plugin/semantic-project-source.js";

// Only the explicitly addressed first line may leave the primary conversation.
export async function configurationBaseline(root, before, event, maxPaths) {
  if (event.reason !== "prompt" || typeof event.prompt !== "string") return;
  const intent = /^Verifier intent:[ \t]*([^\r\n]+)/.exec(event.prompt)?.[1].trim();
  if (!intent) return;

  // Even a Git-clean checkout may differ from its blob after smudge or EOL conversion.
  const tracked = gitFields(await deliveryGit(root, ["ls-files", "--cached", "-z"]));
  const files = new Map();
  for (const path of [...before.paths.keys(), ...tracked]) {
    if (files.has(path) || !configurationPath(path)) continue;
    if (files.size === maxPaths) return { intent, unavailable: true, maxPaths };
    const file = await readDeliveryProjectText(root, path, MAX_FILE_EVIDENCE_BYTES);
    files.set(path, file.missing ? null : file.content);
  }
  return { intent, files };
}

function configurationPath(path) {
  return /\.ya?ml$/.test(path) || path === "omp-plugins.json";
}

export function addConfigurationEvidence(payload, baseline) {
  if (payload.check.id !== "marlens-rules:configuration-intent-alignment") return;
  if (!baseline) {
    payload.missingContext.push("Configuration review needs an explicit turn intent and baseline");
    return {
      nextCheck: "Start the edit prompt with 'Verifier intent: …' or review the comparison explicitly with a handoff.",
    };
  }
  const { context, missingContext } = payload;
  if (missingContext.length) return;
  if (baseline.unavailable) {
    missingContext.push(
      `Configuration baseline exceeds ${baseline.maxPaths} paths. A new pre-edit snapshot is required.`,
    );
    return { needsBaseline: true, nextCheck: "Review the complete comparison explicitly with a handoff." };
  }
  const comparison = [];
  for (const path of context.changedPaths) {
    const after = context.changedCode.find((record) => record.path === path);
    const before = baseline.files.has(path) ? baseline.files.get(path) : null;
    if (
      !configurationPath(path) ||
      before === undefined ||
      !after ||
      after.partial ||
      typeof after.content !== "string" ||
      (after.state === "deleted" && before !== after.content)
    ) {
      missingContext.push(`Incomplete configuration comparison for ${path}`);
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
  context.changedCode.push(...comparison);
  return {
    instructions:
      "Compare changedCode before (deleted) and after (present) against editComparison.intent. Absent means a new file; absent-after means removal. Include state in each source citation. Block if intent is unclear.",
  };
}
