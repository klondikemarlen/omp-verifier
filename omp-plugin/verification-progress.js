import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

import { revalidateVerificationResult } from "#root/omp-plugin/verification-freshness.js";

const CHECK_ID = /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;
const MAX_SUMMARY = 180;
const MAX_LOCATION = 160;
const MAX_ACTION = 180;
const SMALL_SCOPE_INTERVAL_MS = 300;
const MAX_RECHECK_INTERVAL_MS = 1_000;

export function scopedFinding(result) {
  if (!result.freshness || result.stale || (result.status !== "FAIL" && result.status !== "BLOCKED")) return;
  if (result.scope?.attribution !== "provider-owned") return;
  if (typeof result.id !== "string" || result.id.length > 200 || !CHECK_ID.test(result.id)) return;

  const lintRows = result.lintVerdicts?.split("\n");
  const location = scopedLocation(result, lintRows?.find((row) => row.startsWith("Finding: ")) ?? result.evidence);
  const summary = oneLine(
    lintRows?.find((row) => row.startsWith("Message: "))?.slice(9) ?? result.summary,
    MAX_SUMMARY,
  );
  const action = oneLine(result.nextCheck, MAX_ACTION);
  if (!summary || (!location && !action)) return;

  const { repositoryRoot, headCommit, baseCommit, reviewScope, comparisonCommit } = result.scope;
  return {
    token: randomUUID(),
    id: result.id,
    freshness: result.freshness,
    scope: { repositoryRoot, headCommit, baseCommit, reviewScope, comparisonCommit },
    summary,
    location,
    action,
  };
}

export function projectScopedFinding(finding) {
  if (!finding?.freshness || typeof finding.id !== "string" || finding.id.length > 200 || !CHECK_ID.test(finding.id))
    return;

  const summary = oneLine(finding.summary, MAX_SUMMARY);
  const location = oneLine(finding.location, MAX_LOCATION);
  const action = oneLine(finding.action, MAX_ACTION);
  if (!summary || (!location && !action)) return;

  return {
    token: finding.token,
    id: finding.id,
    freshness: finding.freshness,
    scope: finding.scope,
    summary,
    location,
    action,
  };
}

export async function isCurrentFinding(finding) {
  if (!finding?.freshness) return false;

  try {
    return (await revalidateVerificationResult(finding)) === finding;
  } catch {
    return false;
  }
}

// Revalidate only while a finding is visible. The freshness reader reuses file
// identity for the same descriptor, so unchanged inputs need no content reads.
export async function observeScopedFinding(finding, withdraw) {
  if (!(await isCurrentFinding(finding))) return;

  let timer;
  let disposed = false;
  const interval = finding.freshness.baseRef
    ? MAX_RECHECK_INTERVAL_MS
    : Math.min(MAX_RECHECK_INTERVAL_MS, SMALL_SCOPE_INTERVAL_MS + finding.freshness.paths.length);

  function dispose() {
    disposed = true;
    clearTimeout(timer);
  }

  function schedule() {
    timer = setTimeout(recheck, interval);
    timer.unref();
  }

  async function recheck() {
    const isCurrent = await isCurrentFinding(finding);
    if (disposed) return;
    if (!isCurrent) {
      dispose();
      withdraw();
      return;
    }

    schedule();
  }

  schedule();
  return dispose;
}

export function formatScopedFinding(finding) {
  let line = `Provisional finding · ${finding.id}`;
  if (finding.location) line += ` · ${finding.location}`;
  line += ` · ${finding.summary}`;
  if (finding.action) line += ` · Next: ${finding.action}`;
  return line;
}

export function formatReviewAdvice(result) {
  if (result.status !== "ERROR" && result.status !== "FAIL" && result.status !== "BLOCKED") return "";

  const summary = oneLine(result.findings?.[0]?.summary ?? result.summary, MAX_SUMMARY);
  const action = result.status === "ERROR" ? oneLine(result.nextCheck, MAX_ACTION) : undefined;
  let advice = summary ? ` · ${summary}` : "";
  if (action) {
    advice += ` · Next: ${action}`;
  }
  return advice;
}

function oneLine(value, limit) {
  if (typeof value !== "string") return;

  const text = stripVTControlCharacters(value)
    .split(/[\r\n\u2028\u2029]/u, 1)[0]
    .replace(CONTROL_CHARACTERS, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text) return;
  if (text.length > limit) return `${text.slice(0, limit - 1)}…`;
  return text;
}

function scopedLocation(result, diagnostic) {
  if (typeof diagnostic !== "string") return;

  // Evidence is arbitrary provider output. Echo only a known scoped filename and its line/column.
  const text = stripVTControlCharacters(diagnostic);
  let location;
  let firstOffset = Infinity;
  for (const path of result.freshness.paths) {
    if (typeof path !== "string" || !path || path.length > MAX_LOCATION || oneLine(path, MAX_LOCATION) !== path)
      continue;

    const marker = `${path}:`;
    let offset = text.indexOf(marker);
    while (offset !== -1 && offset < firstOffset) {
      const previous = text[offset - 1];
      const position = /^[1-9]\d{0,8}(?::[1-9]\d{0,8})?(?![\d:])/u.exec(text.slice(offset + marker.length));
      if ((!previous || /[\s("'`]/u.test(previous)) && position) {
        const candidate = marker + position[0];
        if (candidate.length <= MAX_LOCATION) {
          firstOffset = offset;
          location = candidate;
          break;
        }
      }
      offset = text.indexOf(marker, offset + marker.length);
    }
  }
  return location;
}
