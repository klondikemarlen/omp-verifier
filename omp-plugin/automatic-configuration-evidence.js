import { deliveryGit } from "#root/omp-plugin/delivery-git.js";
import { MAX_FILE_EVIDENCE_BYTES, readDeliveryProjectText } from "#root/omp-plugin/semantic-project-source.js";

// Only the explicitly addressed first line may leave the primary conversation.
export async function configurationBaseline(root, before, event) {
  if (event.reason !== "prompt" || typeof event.prompt !== "string") return;
  const intent = /^Verifier intent:[ \t]*([^\r\n]+)/.exec(event.prompt)?.[1].trim();
  if (!intent) return;

  // Clean files can be read lazily from the pinned tree. The index cannot
  // reconstruct pre-existing staged, unstaged or untracked work after an edit.
  const drafts = new Map();
  for (const path of before.paths.keys()) {
    if (!/\.ya?ml$/.test(path) && path !== "omp-plugins.json") {
      drafts.set(path, undefined);
      continue;
    }
    const file = await readDeliveryProjectText(root, path, MAX_FILE_EVIDENCE_BYTES);
    drafts.set(path, file.missing ? null : file.content);
  }
  return { intent, drafts, head: before.head };
}

async function beforeContent(root, path, { drafts, head }) {
  if (drafts.has(path)) return drafts.get(path);
  if (!head) return null;
  const entry = await deliveryGit(root, ["ls-tree", "-z", head, "--", path]);
  if (!entry) return null;
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
  if (!blob) return;
  const size = Number(await deliveryGit(root, ["cat-file", "-s", blob]));
  if (size > MAX_FILE_EVIDENCE_BYTES) return;
  const content = await deliveryGit(root, ["cat-file", "blob", blob]);
  if (!content.includes("\0")) return content;
}

export async function addConfigurationEvidence(root, payload, baseline) {
  if (payload.check.id !== "marlens-rules:configuration-intent-alignment") return;
  if (!baseline) {
    payload.missingContext.push("Configuration review needs an explicit turn intent and baseline");
    return;
  }
  const { context, missingContext } = payload;
  if (missingContext.length) return;
  const comparison = [];
  for (const path of context.changedPaths) {
    const after = context.changedCode.find((record) => record.path === path);
    const before = await beforeContent(root, path, baseline);
    if (
      before === undefined ||
      !after ||
      after.partial ||
      typeof after.content !== "string" ||
      (after.state === "deleted" && before !== after.content)
    ) {
      missingContext.push(`Incomplete configuration comparison for ${path}`);
      return;
    }
    if (after.state === "present") {
      if (before === null) comparison.push({ path, state: "absent" });
      else comparison.push({ path, state: "deleted", source: "changed-code", content: before });
    } else {
      comparison.push({ path, state: "absent-after" });
    }
  }
  context.editIntent = baseline.intent;
  context.changedCode.push(...comparison);
}
