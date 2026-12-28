import { stripVTControlCharacters } from "node:util";

export const LINT_VERDICTS = "Lint verdicts:";
export const LINT_EVIDENCE = "Retained execution evidence:";

function shellWord(value) {
  return /^[a-zA-Z0-9_./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function bindingRemedy(tool) {
  const alternative = tool === "eslint" ? " or use the documented disposable Compose forwarder" : "";
  return `Bind direct ${tool} with appendPaths: true and no fixed targets${alternative}.`;
}

export function lintEvidenceDetail(outcome, { hasVerdicts }) {
  const { evidence = "", blockedReason, manualCheck, tool } = outcome;
  if (blockedReason !== "unsupported-binding") return evidence;

  const rows = [evidence];
  if (!hasVerdicts) {
    rows.unshift(bindingRemedy(tool));
  }
  if (manualCheck) {
    const cwd = shellWord(manualCheck.cwd);
    const command = manualCheck.argv.map(shellWord).join(" ");
    rows.push(`Manual check from ${cwd} (not a Verifier PASS): ${command}`);
  }
  return rows.join("\n");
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
    rows.push(`BLOCKED — lint did not complete · ${label}`, `Reason: ${outcome.summary}`);
    if (outcome.executionReason) {
      rows.push(`Execution: ${outcome.executionReason}`);
    }
    if (outcome.reportedFindings || outcome.diagnosticsObserved) {
      rows.push("Partial diagnostics do not establish a completed lint verdict.");
    } else {
      rows.push("No source violation established for this package.");
    }
    if (outcome.blockedReason === "unsupported-binding") {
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
