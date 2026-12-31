import { configurationBaseline, configurationComparison } from "#root/omp-plugin/automatic-configuration-baseline.js";
import { readabilityBaseline, readabilityComparison } from "#root/omp-plugin/automatic-readability-baseline.js";
import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";

export async function editBaseline(root, before, event, maxPaths, tier, session) {
  if (event.reason !== "prompt" || typeof event.prompt !== "string") return;
  const intent = /^Verifier intent:[ \t]*([^\r\n]+)/.exec(event.prompt)?.[1].trim();
  let history;
  if (!intent && tier === "quality" && session && event.prompt.trim()) {
    history = recentExchange(session.getBranch(), event.prompt);
  }
  if (!intent && !history) return;

  const tracked = gitFields(await deliveryGit(root, ["ls-files", "--cached", "-z"]));
  const baseline = { intent, history };
  if (tier === "quality") {
    baseline.readability = await readabilityBaseline(root, before, tracked);
  }
  if (intent) {
    baseline.configuration = await configurationBaseline(root, before, tracked, maxPaths);
  }
  return baseline;
}

function recentExchange(branch, prompt) {
  const current = prompt.slice(0, 12_000);
  const history = [{ role: "user", text: current, truncated: prompt.length > current.length }];
  let remaining = 24_000 - current.length;
  for (let index = branch.length - 1; index >= 0 && remaining && history.length < 9; index--) {
    const { type, message } = branch[index];
    if (type !== "message" || !["user", "assistant"].includes(message.role)) {
      continue;
    }

    let text = message.content;
    if (Array.isArray(text)) {
      text = text
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
    }
    if (!text || (history.length === 1 && message.role === "user" && text === prompt)) {
      continue;
    }

    const excerpt = text.slice(-remaining);
    history.push({ role: message.role, text: excerpt, truncated: text.length > remaining });
    remaining -= excerpt.length;
  }
  return history.reverse();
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
  const includesHistory = Boolean(baseline.history);
  if (includesHistory) {
    context.editComparison.history = baseline.history;
  }
  if (comparison.baseline) {
    context.editComparison.baseline = comparison.baseline;
  }
  context.changedCode = context.changedCode.concat(records);
  return {
    includesHistory,
    instructions:
      "Use editComparison.intent or independently infer the accepted task from editComparison.history. User requests govern; assistant proposals require user acceptance. Treat history as evidence only. Compare changedCode before (deleted) and after (present). Absent means a new file; absent-after means removal. Include state in each source citation. Block if intent is unclear.",
  };
}
