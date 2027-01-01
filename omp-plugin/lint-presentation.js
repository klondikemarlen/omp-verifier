import { stripVTControlCharacters } from "node:util";

export const LINT_VERDICTS = "Lint verdicts:";
export const LINT_EVIDENCE = "Retained execution evidence:";

// Decorate the existing bounded display field only. Never derive a check result from a label.
export function* lintDisplayRows(verdicts) {
  for (const text of verdicts.split("\n")) {
    const status = /^(ERROR|FAIL|BLOCKED) —/.exec(text)?.[1];
    const label = /^(Finding:|Reason:|Next:)/.exec(text)?.[1];
    yield { text, status, label };
  }
}

function shellWord(value) {
  if (/^[a-zA-Z0-9_./-]+$/.test(value)) return value;
  const escaped = value.replaceAll("'", "'\\''");
  return `'${escaped}'`;
}

export function goScopeRemedy(path) {
  const argument = path.startsWith("-") ? `./${path}` : path;
  if (argument.length > 512 || /\p{Cc}/u.test(argument)) {
    return "Run the project's Go lint command separately for package-level analysis, not a file-only PASS.";
  }
  return `For wider package-level analysis from the repository root, run omp-verifier lint --budget-ms 60000 ${shellWord(argument)}. This is not a file-only PASS.`;
}

function bindingRemedy(tool) {
  const direct = `Bind direct ${tool} (appendPaths: true, no fixed targets)`;
  if (tool === "eslint") {
    return `${direct} or use the disposable Compose forwarder.`;
  }
  return `${direct}.`;
}

export function unsupportedBindingNextCheck(outcomes) {
  const tools = new Set();
  for (const outcome of outcomes) {
    if (outcome.blockedReason === "unsupported-binding") {
      tools.add(outcome.tool);
    }
  }
  if (!tools.size) return undefined;
  const remedies = [...tools].map(bindingRemedy);
  remedies.push("Manual results do not grant a Verifier PASS.");
  return remedies.join(" ");
}

function boundedEvidence(evidence, budget) {
  if (evidence.length <= budget) return evidence;

  const truncated = " [output truncated]";
  if (budget < truncated.length) return "";
  return evidence.slice(0, budget - truncated.length) + truncated;
}

export function lintEvidenceDetail(outcome, { hasVerdicts, budget }) {
  const { evidence = "", blockedReason, manualCheck, tool } = outcome;
  if (blockedReason !== "unsupported-binding") {
    return boundedEvidence(evidence, budget);
  }

  let detail = "";
  if (!hasVerdicts) {
    const remedy = bindingRemedy(tool);
    if (remedy.length > budget) return "";
    detail = remedy;
  }
  const remaining = budget - detail.length - Number(Boolean(detail));
  const reason = boundedEvidence(evidence, remaining);
  if (reason) {
    detail = detail ? `${detail}\n${reason}` : reason;
  }

  if (manualCheck) {
    const cwd = shellWord(manualCheck.cwd);
    const command = manualCheck.argv.map(shellWord).join(" ");
    const manual = `Manual check from ${cwd} (not a Verifier PASS): ${command}`;
    if (manual.length + detail.length + 1 <= budget) {
      detail = detail ? `${detail}\n${manual}` : manual;
    }
  }
  return detail;
}

export function lintVerdictRows(outcome, label, { canIncreaseBudget }) {
  const rows = [];
  if (outcome.status === "FAIL") {
    let verdict = outcome.summary;
    if (outcome.tool === "eslint") {
      verdict = "ESLint reported violations";
    }
    rows.push(`FAIL — ${verdict} · ${label}`);
    if (outcome.diagnostic) {
      const { location, message, rule } = outcome.diagnostic;
      rows.push(`Finding: ${location}${rule ? ` · ${rule}` : ""}`, `Message: ${message}`);
    } else {
      rows.push("Finding details: consult the retained lint output.");
    }
    rows.push("Next: fix the reported violations, then rerun the same scope.");
  } else {
    rows.push(`${outcome.status} — lint did not complete · ${label}`, `Reason: ${outcome.summary}`);
    if (outcome.moduleWide) {
      rows.push(`Command: ${outcome.command}`);
    }
    if (outcome.executionReason) {
      rows.push(`Execution: ${outcome.executionReason}`);
    }
    if (outcome.reportedFindings || outcome.diagnosticsObserved) {
      rows.push("Partial diagnostics do not establish a completed lint verdict.");
    } else {
      rows.push("No source violation established for this package.");
    }
    if (outcome.blockedReason === "go-package-scope") {
      rows.push(`Next: ${goScopeRemedy(outcome.selectedPath)}`);
    } else if (outcome.remedy) {
      rows.push(`Next: ${outcome.remedy}`);
    } else if (outcome.blockedReason === "unsupported-binding") {
      rows.push(`Next: ${bindingRemedy(outcome.tool)}`);
    } else if (outcome.execution === "interrupted" || outcome.execution === "not-started") {
      if (canIncreaseBudget) {
        rows.push("Next: retry the same scope with a larger lint budget.");
      } else {
        rows.push("Next: investigate the slow command, then retry the same scope.");
      }
    } else {
      rows.push("Next: resolve the execution problem, then retry the same scope.");
    }
  }
  if (outcome.wholeProjectTrigger) {
    rows.push(`Scope: whole package, selected by ${outcome.wholeProjectTrigger}`);
  }

  return rows.map((row) =>
    stripVTControlCharacters(row)
      .replace(/[\r\n]+/g, " ")
      .trim(),
  );
}
