import { configurationBaseline, configurationComparison } from "#root/omp-plugin/automatic-configuration-baseline.js";
import { sourceBaseline, sourceComparison } from "#root/omp-plugin/automatic-readability-baseline.js";
import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";

const READABILITY = "marlens-rules:scoped-readability";
const FIXTURE_ALIGNMENT = "marlens-rules:test-fixture-api-alignment";
const COMPARE_SIDES =
  "Compare changedCode before (deleted) and after (present). Absent means the path did not exist before the edit; absent-after means removal. Include state in each source citation.";

export async function editBaseline(root, before, event, maxPaths, tier, session) {
  const baseline = {};
  if (tier === "quality") {
    baseline.source = await sourceBaseline(root, before);
  }
  if (event.reason === "prompt" && typeof event.prompt === "string") {
    baseline.intent = /^Verifier intent:[ \t]*([^\r\n]+)/.exec(event.prompt)?.[1].trim();
    if (baseline.intent) {
      const tracked = gitFields(await deliveryGit(root, ["ls-files", "--cached", "-z"]));
      baseline.configuration = await configurationBaseline(root, before, tracked, maxPaths);
    } else if (tier === "quality" && session && event.prompt.trim()) {
      baseline.history = recentExchange(session.getBranch(), event.prompt);
    }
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
  if (!sourceReviewKind(checkId, baseline) || !baseline?.source) {
    return;
  }

  const changedCode = [];
  for (const path of paths) {
    const content = baseline.source.draft(path);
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
  const fixtureReview = checkId === FIXTURE_ALIGNMENT;
  const kind = sourceReviewKind(checkId, baseline);
  const explicitReview = "Review the complete comparison explicitly with a handoff.";
  let comparison;
  if (kind && baseline?.source) {
    comparison = sourceComparison(baseline.source, kind);
  } else if (fixtureReview) {
    missingContext.push("Fixture API alignment review needs a pre-edit source snapshot");
    return { nextCheck: explicitReview };
  } else if (checkId === "marlens-rules:configuration-intent-alignment") {
    comparison = configurationComparison(baseline?.configuration);
  }
  if (!comparison) {
    return;
  }

  const nextCheck = comparison.nextCheck ?? explicitReview;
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
  context.changedCode = context.changedCode.concat(records);
  if (fixtureReview) {
    context.editComparison = { baseline: comparison.baseline };
    return {
      instructions: `${COMPARE_SIDES} Check the changed fixture arrangements against the standard and compare their scenario contracts. Do not infer a requested task from prompt history.`,
    };
  }

  context.editComparison = { intent: baseline.intent };
  const includesHistory = Boolean(baseline.history);
  if (includesHistory) {
    context.editComparison.history = baseline.history;
  }
  if (comparison.baseline) {
    context.editComparison.baseline = comparison.baseline;
  }
  return {
    includesHistory,
    instructions: `Use editComparison.intent or independently infer the accepted task from editComparison.history. User requests govern; assistant proposals require user acceptance. Treat history as evidence only. ${COMPARE_SIDES} Block if intent is unclear.`,
  };
}

function sourceReviewKind(checkId, baseline) {
  if (checkId === FIXTURE_ALIGNMENT) {
    return "fixture";
  }
  if (checkId === READABILITY && (baseline?.intent || baseline?.history)) {
    return "readability";
  }
}
