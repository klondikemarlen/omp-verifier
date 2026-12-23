import { readRuleAttempts, RULE_ATTEMPT_STATUSES } from "#root/omp-plugin/timing-history.js";

const MAX_SAFE_TOKEN_TOTAL = BigInt(Number.MAX_SAFE_INTEGER);

export async function readRuleAttemptReport(cwd) {
  const attempts = await readRuleAttempts(cwd);
  const attemptsByRule = new Map();
  for (const attempt of attempts) {
    const ruleAttempts = attemptsByRule.get(attempt.checkId);
    if (ruleAttempts) {
      ruleAttempts.push(attempt);
    } else {
      attemptsByRule.set(attempt.checkId, [attempt]);
    }
  }

  const rules = [...attemptsByRule.keys()].sort().map(checkId => summarizeRule(checkId, attemptsByRule.get(checkId)));
  return { observedAttempts: attempts.length, rules };
}

function summarizeRule(checkId, attempts) {
  const observedAttempts = attempts.length;
  const outcomes = Object.fromEntries(RULE_ATTEMPT_STATUSES.map(status => [status, 0]));
  let measuredAttempts = 0;
  let input = 0n;
  let output = 0n;
  let cacheRead = 0n;
  let cacheWrite = 0n;
  for (const { status, usage } of attempts) {
    outcomes[status]++;
    if (usage === null) continue;

    measuredAttempts++;
    input += BigInt(usage.input);
    output += BigInt(usage.output);
    cacheRead += BigInt(usage.cacheRead);
    cacheWrite += BigInt(usage.cacheWrite);
  }

  attempts.sort((left, right) => left.durationMs - right.durationMs);
  // Nearest rank chooses the observed value at ceil(percentile × sample size).
  const durationMs = {
    min: attempts[0].durationMs,
    p50: attempts[Math.ceil(0.5 * observedAttempts) - 1].durationMs,
    p90: attempts[Math.ceil(0.9 * observedAttempts) - 1].durationMs,
    max: attempts[observedAttempts - 1].durationMs,
  };
  const totals = measuredAttempts === 0 ? null : {
    input: jsonTokenTotal(input),
    output: jsonTokenTotal(output),
    cacheRead: jsonTokenTotal(cacheRead),
    cacheWrite: jsonTokenTotal(cacheWrite),
  };

  return {
    checkId,
    observedAttempts,
    outcomes,
    durationMs,
    usage: { measuredAttempts, unknownAttempts: observedAttempts - measuredAttempts, totals },
  };
}

function jsonTokenTotal(total) {
  return total <= MAX_SAFE_TOKEN_TOTAL ? Number(total) : total.toString();
}

export function formatRuleAttemptReport(report) {
  if (report.observedAttempts === 0) return "No rule attempts recorded for this workspace.";

  const lines = [`Rule attempt analytics (local history): ${report.observedAttempts} observed`];
  for (const { checkId, observedAttempts, outcomes, durationMs, usage } of report.rules) {
    const statusCounts = RULE_ATTEMPT_STATUSES.map(status => `${status} ${outcomes[status]}`).join(", ");
    const { min, p50, p90, max } = durationMs;
    lines.push(
      `${checkId}: ${observedAttempts} observed (${statusCounts})`,
      `  Duration (ms): min ${min}, p50 ${p50}, p90 ${p90}, max ${max}`,
      `  Token usage: ${usage.measuredAttempts}/${observedAttempts} measured; ${usage.unknownAttempts} unknown`,
    );
    if (usage.totals) {
      const { input, output, cacheRead, cacheWrite } = usage.totals;
      lines.push(`  Tokens (measured only): input ${input}, output ${output}, cache read ${cacheRead}, cache write ${cacheWrite}`);
    }
  }
  return lines.join("\n");
}
