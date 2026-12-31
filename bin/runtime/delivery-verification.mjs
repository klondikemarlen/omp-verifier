const CHECK_STATUSES = new Set(["PASS", "FAIL", "BLOCKED", "ERROR", "SUPPRESSED", "PENDING"]);

export function validCheckResult(result) {
  return (
    result &&
    !Array.isArray(result) &&
    CHECK_STATUSES.has(result.status) &&
    typeof result.id === "string" &&
    result.id.trim() &&
    typeof result.summary === "string" &&
    result.summary.trim() &&
    (result.evidence === undefined || typeof result.evidence === "string") &&
    (result.nextCheck === undefined || typeof result.nextCheck === "string")
  );
}

export function isDeterministicBlocker(result) {
  return (
    ["FAIL", "BLOCKED", "ERROR"].includes(result.status) &&
    !result.evaluation &&
    result.scope?.attribution !== "semantic-findings"
  );
}

export function validateRecordedBlockers(blockers) {
  if (
    !Array.isArray(blockers) ||
    !blockers.every((result) => validCheckResult(result) && isDeterministicBlocker(result))
  ) {
    throw new Error("delivery handoff check has an invalid shape or identity");
  }
}
