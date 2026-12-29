import { stripVTControlCharacters } from "node:util";

export function formatSemanticDiagnostics(diagnostics) {
  if (diagnostics.reason === "diagnostics-unavailable") {
    return "Diagnostics unavailable — check and verdict unknown";
  }

  const { checkId, checkLabel, status, requestedId, currentId, superseded, settlement } = diagnostics;
  const label = requirementLabel(checkId, checkLabel);
  if (diagnostics.reason === "no-matching-review") {
    return `${label} — UNKNOWN (${checkId})\n  No matching review for requested ID: ${requestedId}`;
  }

  const scope = settlement ? settlement.scope : diagnostics.lineage?.current?.scope;
  const lines = [`${label} — ${status} (${checkId})`];
  if (settlement) {
    lines.push("  Retained verdict; freshness not checked");
    if (diagnostics.modelSource) lines.push(`  Model selection: ${diagnostics.modelSource}`);
    if (diagnostics.reviewers) {
      const models = diagnostics.reviewers.join(", ") || "unknown";
      lines.push(`  Responding models: ${models}`);
    }
  } else {
    lines.push("  No retained verdict; freshness not checked");
    if (diagnostics.pickup === "running") {
      lines.push("  Pickup: assessor holds this request");
    } else if (diagnostics.pickup === "unconfirmed") {
      lines.push("  Pickup: unconfirmed");
    }
    if (diagnostics.lastOperationAt) {
      const { uniquePages, pages } = diagnostics.progress;
      lines.push(
        `  ${diagnostics.phase} · ${uniquePages}/${pages} pages delivered · last operation ${diagnostics.lastOperationAt}`,
      );
    }
  }

  lines.push(
    `  ${settlement ? "Scope" : "Prepared scope"}: ${reviewScopeLabel(scope?.reviewScope)}`,
    `  Head: ${scope?.headCommit ?? "unknown"}`,
    `  Base: ${scope?.baseCommit ?? "unknown"}`,
    `  Comparison: ${scope?.comparisonCommit ?? "unknown"}`,
  );
  if (superseded) {
    lines.push(`  Requested: ${requestedId} (superseded)`, `  Current successor: ${currentId}`);
  } else {
    lines.push(`  Current request: ${currentId}`);
  }
  return lines.join("\n");
}

function requirementLabel(checkId, checkLabel) {
  if (checkLabel) {
    const label = stripVTControlCharacters(checkLabel)
      .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
      .trim();
    if (label) return label;
  }

  const slug = checkId.slice(checkId.indexOf(":") + 1);
  return slug.replace(/[-_.]+/g, " ").replace(/\b[a-z]/g, (firstLetter) => firstLetter.toUpperCase());
}

function reviewScopeLabel(reviewScope) {
  if (reviewScope === "commit") return "tip review";
  if (reviewScope === "final") return "cumulative final review";

  return "unknown";
}

export default formatSemanticDiagnostics;
