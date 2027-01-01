import { stripVTControlCharacters } from "node:util";

import { LINT_EVIDENCE, LINT_VERDICTS, lintDisplayRows } from "#root/omp-plugin/lint-presentation.js";
import { resumeReviewCommand, shortReviewRequestId } from "#root/omp-plugin/semantic-review-pages.js";

function indented(value) {
  const lines = [];
  for (let line of value.split("\n")) {
    while (line.length > 160) {
      let boundary = line.lastIndexOf(" ", 160);
      if (boundary < 1) boundary = line.indexOf(" ", 160);
      if (boundary < 1) break;

      lines.push(line.slice(0, boundary));
      line = line.slice(boundary + 1);
    }
    lines.push(line);
  }
  return lines.join("\n  ");
}

function findingLocation(path, line, state) {
  let location = path;
  if (line !== undefined) {
    location += `:${line}`;
  }
  if (state === "deleted") {
    location += " (deleted)";
  }
  return location;
}

function formatVerificationResult(result, { compact = false, transcript = false, label = result.id } = {}, append) {
  const lines = [];
  const styled = [];
  function addLine(text, prefix, color) {
    if (append && prefix) {
      styled.push({ index: lines.length, prefix, color });
    }
    lines.push(text);
  }

  const briefLint =
    transcript && result.lintVerdicts && result.status === "BLOCKED" && result.lintBudgetExhaustedMs === undefined;
  if (label) {
    addLine(`${result.status} ${label}`, result.status, checkStatuses.get(result.status)?.color);
  }
  if (!briefLint) {
    lines.push(`  ${indented(result.summary)}`);
  }
  if (result.evaluation?.reused) {
    lines.push(`  Retained assessment: ${result.evaluation.requestId} (not evaluated again)`);
  }

  if (!compact && result.standard) {
    lines.push(`  Standard: ${indented(result.standard.source)}`);
    lines.push(`  Quality standard: ${indented(result.standard.gold)}`);
  }

  if (!compact && result.scope) {
    const scope = result.scope;
    lines.push(`  Scope: ${scope.mode}; ${scope.attribution}; checkout ${scope.repositoryRoot}`);
    if (scope.baseRef) {
      lines.push(
        `  Base: ${scope.baseRef} (${scope.baseCommit}); merge base ${scope.mergeBaseCommit}; head ${scope.headCommit}`,
      );
    }
    if (scope.wholeFilePaths?.length) {
      lines.push(`  Whole-file cleanup: ${indented(scope.wholeFilePaths.join(", "))}`);
    }
  }

  for (const finding of result.findings ?? []) {
    const location = findingLocation(finding.path, finding.line, finding.state);
    addLine(`  Finding: ${indented(`${location}: ${finding.summary}`)}`, "  Finding:", "strong");
    if (finding.introducedBy) {
      const introducer = findingLocation(finding.introducedBy, finding.introducedByLine, finding.introducedByState);
      lines.push(`  Introduced by: ${indented(`${introducer}: ${finding.regression}`)}`);
    }
  }

  if (result.reviewRequest && !transcript) {
    let requestArgument = result.reviewRequest.path;
    if (result.status === "PENDING") {
      requestArgument = shortReviewRequestId(result.reviewRequest) ?? requestArgument;
    }
    lines.push(`  Review request: ${requestArgument}`);
    lines.push(`  Reviewer action: ${resumeReviewCommand(requestArgument)}`);
  }

  if (result.lintVerdicts && result.evidence) {
    if (!transcript) {
      addLine(`  ${LINT_VERDICTS}`, `  ${LINT_VERDICTS}`, "strong");
    }
    for (const { text, status, label } of lintDisplayRows(result.lintVerdicts)) {
      if (status) {
        addLine(`  ${text}`, `  ${status}`, checkStatuses.get(status).color);
      } else {
        addLine(`  ${text}`, label && `  ${label}`, label === "Next:" ? "accent" : "strong");
      }
    }
    if (!briefLint) {
      addLine(`  ${LINT_EVIDENCE}`, `  ${LINT_EVIDENCE}`, "strong");
      lines.push(`  ${result.evidence.replaceAll("\n", "\n  ")}`);
    }
  } else if (result.evidence) {
    lines.push(`  Evidence: ${indented(result.evidence)}`);
  }

  if (result.nextCheck && !briefLint) {
    addLine(`  Next check: ${indented(result.nextCheck)}`, "  Next check:", "accent");
  }

  if (!append) return lines.join("\n");

  let cursor = 0;
  for (const [index, line] of lines.entries()) {
    if (index) {
      append("\n");
    }
    const text = stripVTControlCharacters(line);
    const style = styled[cursor];
    if (style?.index === index) {
      append(style.prefix, style.color);
      append(text.slice(style.prefix.length));
      cursor++;
    } else {
      append(text);
    }
  }
}

export function formatVerificationResults(results) {
  return results.map((result) => formatVerificationResult(result)).join("\n\n");
}

const checkStatuses = new Map([
  ["ERROR", { icon: "⚠", total: "errors", color: "error" }],
  ["FAIL", { icon: "×", total: "failed", color: "error" }],
  ["BLOCKED", { icon: "!", total: "blocked", color: "warning" }],
  ["PENDING", { icon: "❯", total: "pending" }],
  ["SUPERSEDED", { icon: "↻", total: "superseded" }],
  ["SUPPRESSED", { icon: "–", total: "not run" }],
  ["N/A", { icon: "–", total: "not applicable" }],
  ["PASS", { icon: "✓", total: "passed", color: "success" }],
]);

function checkLabel(label) {
  return stripVTControlCharacters(label).replace(/[\r\n]+/g, " ");
}

function checkTotals(results) {
  const counts = new Map();
  for (const { status } of results) counts.set(status, (counts.get(status) ?? 0) + 1);

  const totals = [];
  for (const [status, { total, color }] of checkStatuses) {
    const count = counts.get(status);
    if (!count) continue;
    const label = status === "ERROR" && count === 1 ? "error" : total;
    totals.push({ value: `${count} ${label}`, color });
    counts.delete(status);
  }
  for (const [status, count] of counts) totals.push({ value: `${count} ${status.toLowerCase()}` });
  return totals;
}

function createReport() {
  let text = "";
  const styles = [];

  function append(value, color) {
    if (color) styles.push({ start: text.length, end: text.length + value.length, color });
    text += value;
  }

  function row(status, label) {
    const { icon = "?", color } = checkStatuses.get(status) ?? {};
    append(`${icon} ${status}`, color);
    append(` ${checkLabel(label)}`, "strong");
  }

  function detail(result, options) {
    formatVerificationResult(result, options, append);
  }

  function finish(results, durationMs, failuresOnly = false) {
    append(failuresOnly ? "\n\n   Shown  " : "\n\n  Checks  ");
    for (const [index, { value, color }] of checkTotals(results).entries()) {
      if (index) append(" | ");
      append(value, color);
    }
    append(` (${results.length})\nDuration  ${formatDuration(durationMs)}`);
    return build();
  }

  function appendReport(report) {
    const offset = text.length;
    for (const { start, end, color } of report.styles) {
      styles.push({ start: offset + start, end: offset + end, color });
    }
    append(report.text);
  }

  function snapshot() {
    const savedStyles = styles.slice();
    return { text, styles: savedStyles };
  }

  function build() {
    return { text, styles };
  }

  return { append, appendReport, row, detail, finish, snapshot, build };
}

export function isFailureReportResult({ status }) {
  return (
    status === "ERROR" || status === "FAIL" || status === "BLOCKED" || status === "PENDING" || status === "SUPERSEDED"
  );
}

function collectionCoverage(results) {
  const paths = new Set();
  for (const { collection, scope } of results) {
    if (collection?.unit !== "file" && collection?.unit !== "files") continue;

    for (const path of collection.paths.length ? collection.paths : (scope?.changedPaths ?? [])) paths.add(path);
  }
  return paths.size;
}

function collectionResultLabel({ id, collection, scope }) {
  const paths = collection?.paths ?? scope?.changedPaths ?? [];
  if (paths.length === 1) return `${id} · ${checkLabel(paths[0])}`;
  if (paths.length > 1) return `${id} · ${paths.length} files`;

  return id;
}

function formatCollectionReport(
  results,
  { tier, labels, durationMs, failuresOnly, collection, transcript },
  origin,
  target,
) {
  const report = createReport();
  appendRunHeading(report, origin, tier, target?.label);

  const groups = new Map();
  for (const result of results) {
    if (failuresOnly && !isFailureReportResult(result)) continue;

    const group = groups.get(result.id);
    if (group) group.push(result);
    else groups.set(result.id, [result]);
  }

  for (const [id, group] of groups) {
    const label = labels.get(id);
    const name = label && label !== id ? `${label} (${id})` : id;
    report.append("\n");
    report.append(checkLabel(name), "strong");
    for (const { value, color } of checkTotals(group)) {
      report.append(" · ");
      report.append(value, color);
    }
  }

  const details = results.filter(isFailureReportResult);
  if (details.length) report.append("\n\nCheck details", "strong");

  for (const result of details) {
    report.append("\n\n");
    report.detail(result, {
      compact: true,
      transcript,
      label: collectionResultLabel(result),
    });
  }

  if (!groups.size) {
    if (failuresOnly) report.append("\nNo results matched the failure-only filter.");
    else report.append("\nNo verification checks applied. No verdict was recorded.");
  }

  const covered = collectionCoverage(results);
  report.append(`\n\nCoverage  ${covered} of ${collection.tracked} tracked files in file-scoped checks`);
  return report.finish(failuresOnly ? details : results, durationMs, failuresOnly);
}

function fileTarget(paths) {
  if (paths.size === 1) {
    const path = paths.values().next().value;
    return `File     ${checkLabel(path)}`;
  }
  if (paths.size > 1) {
    return `Files    ${paths.size} in the working tree`;
  }
}

function runTarget(results, { collection, selectedTarget, targetDirectory }) {
  if (collection) {
    const key = JSON.stringify([targetDirectory, "collection", collection.repo, collection.target]);
    const label = `Target   ${checkLabel(collection.target)}`;
    return { key, label };
  }

  const final = results.find(({ scope }) => scope?.reviewScope === "final")?.scope;
  if (final) {
    const key = JSON.stringify(["final", final.baseCommit, final.headCommit]);
    const label = `Final review   ${final.baseCommit.slice(0, 12)}..${final.headCommit.slice(0, 12)}`;
    return { key, label };
  }

  const commit =
    selectedTarget?.commit ?? results.find(({ scope }) => scope?.reviewScope === "commit")?.scope.headCommit;
  if (commit) {
    const label = `Commit   ${commit.slice(0, 12)}`;
    return { key: `commit:${commit}`, label };
  }

  const paths = new Set();
  if (typeof selectedTarget === "string") {
    paths.add(selectedTarget);
  } else {
    for (const { scope } of results) {
      for (const path of scope?.changedPaths ?? []) {
        paths.add(path);
      }
    }
  }
  const label = fileTarget(paths);
  if (label) {
    const sortedPaths = [...paths].sort();
    const key = JSON.stringify([targetDirectory, "files", sortedPaths]);
    return { key, label };
  }
}

function appendReportHeading(report, origin, tier) {
  report.append(` · ${origin}`);
  if (tier) {
    report.append(` · ${tier[0].toUpperCase()}${tier.slice(1)}`);
  }
}

function appendRunHeading(report, origin, tier, target) {
  report.append("Verifier", "accent");
  appendReportHeading(report, origin, tier);
  if (target) {
    report.append(`\n${target}`);
  }
}

const AGENT_CHECKS = "Agent checks";
const MANUAL_RUN = "Manual run";

export function formatAgentRunReport(results, options) {
  const target = runTarget(results, options);
  const report = formatRunPanel(results, options, AGENT_CHECKS, target);
  if (!report) return;

  return { ...report, target, tier: options.tier };
}

export function formatManualRunPanel(results, options) {
  const target = runTarget(results, options);
  return formatRunPanel(results, options, MANUAL_RUN, target);
}

function formatRunPanel(results, options, origin, target) {
  const { tier, durationMs, failuresOnly, collection } = options;
  const visible = failuresOnly ? results.filter(isFailureReportResult) : results;
  if (!visible.length) return;

  const report = createReport();
  appendRunHeading(report, origin, tier, target?.label);
  const preview = report.finish(visible, durationMs, failuresOnly);
  const expanded = formatRunDetails(collection ? results : visible, { ...options, transcript: true }, origin, target);
  return { preview, expanded };
}

export function formatAgentBatchReport(reports) {
  let commonTier = reports[0]?.tier;
  const targets = new Map();
  for (const { target, tier } of reports) {
    if (tier !== commonTier) {
      commonTier = undefined;
    }
    if (target) {
      targets.set(target.key, target.label);
    }
  }
  let target;
  if (targets.size === 1) {
    target = targets.values().next().value;
  } else if (targets.size > 1) {
    target = `${targets.size} targets`;
  }

  const heading = createReport();
  appendRunHeading(heading, AGENT_CHECKS, commonTier, target);
  heading.append(`\n${reports.length} check scopes need attention`);
  const preview = heading.snapshot();
  for (const { expanded } of reports) {
    heading.append("\n\n");
    heading.appendReport(expanded);
  }
  const expanded = heading.build();
  return { preview, expanded };
}

export function formatOnDemandReport(results, options) {
  const origin = options.agentRun ? AGENT_CHECKS : MANUAL_RUN;
  const target = runTarget(results, options);
  return formatRunDetails(results, options, origin, target);
}

function formatRunDetails(results, options, origin, target) {
  const { tier, labels, durationMs, failuresOnly, collection, transcript = false } = options;
  if (collection) {
    return formatCollectionReport(results, options, origin, target);
  }
  if (!results.length) return;

  const report = createReport();
  appendRunHeading(report, origin, tier, target?.label);
  report.append("\n");
  for (const result of results) {
    const label = labels.get(result.id);
    const name = label && label !== result.id ? `${label} (${result.id})` : result.id;
    report.append("\n");
    if (transcript && result.lintVerdicts && result.evidence) {
      report.append(checkLabel(name), "strong");
    } else {
      report.row(result.status, name);
    }
    if (transcript && (result.status !== "PASS" || result.evaluation)) {
      report.append("\n");
      report.detail(result, { compact: true, transcript, label: null });
    } else if (result.status === "PASS" && !result.evaluation) {
      const summary = stripVTControlCharacters(result.summary).split(/\r\n?|\n/, 1)[0];
      if (summary) {
        report.append(` — ${summary}`);
      }
    }
  }

  if (transcript) return report.finish(results, durationMs, failuresOnly);
  const details = results.filter((result) => result.status !== "PASS" || result.evaluation);
  if (details.length) report.append("\n\nCheck details", "strong");
  for (const result of details) {
    report.append("\n\n");
    report.detail(result);
  }
  return report.finish(results, durationMs, failuresOnly);
}

const MAX_AUTOMATIC_SECTIONS = 3;
const MAX_AUTOMATIC_LINE = 120;

function appendAutomaticPreview(lines, value, lineLimit) {
  if (!value) return;

  const rows = stripVTControlCharacters(value).split(/\r\n?|\n/);
  let shown = 0;
  let shortened = false;
  for (const row of rows) {
    const text = row.trim();
    if (!text) continue;
    if (shown === lineLimit) {
      shortened = true;
      break;
    }
    const clipped = text.length > MAX_AUTOMATIC_LINE;
    lines.push(`  ${clipped ? `${text.slice(0, MAX_AUTOMATIC_LINE - 1)}…` : text}`);
    shown++;
    shortened ||= clipped;
  }
  if (shortened) lines.push("  … Preview shortened");
}

function blockerSections(blocked) {
  const groups = new Map();
  for (const { id, label, ...detail } of blocked) {
    const key = JSON.stringify(detail);
    let group = groups.get(key);
    if (!group) {
      group = { detail, ids: [], labels: [] };
      groups.set(key, group);
    }
    group.ids.push(id);
    group.labels.push(label ?? id);
  }
  return Array.from(groups.values(), ({ detail, ids, labels }) => {
    const id = ids.join(", ");
    const label = labels.join(", ");
    return { ...detail, id, label, count: ids.length };
  });
}

export function formatAutomaticEditReport(results, { tier, durationMs, changedPaths, expanded = false }) {
  const errors = results.filter(({ status }) => status === "ERROR");
  const failures = results.filter(({ status }) => status === "FAIL");
  const blocked = results.filter(({ status }) => status === "BLOCKED");
  const attention = errors.length + failures.length + blocked.length;
  if (!attention) return;

  let verdict = "BLOCKED";
  if (errors.length) {
    verdict = "ERROR";
  } else if (failures.length) {
    verdict = "FAIL";
  }

  const report = createReport();
  report.append(verdict, checkStatuses.get(verdict).color);
  report.append(" Verifier", "strong");
  appendReportHeading(report, "Automatic edit", tier);
  let target;
  if (changedPaths) {
    target = fileTarget(changedPaths);
  } else {
    target = runTarget(results, {})?.label;
  }
  if (target) {
    report.append(`\n${target}`);
  }
  let visibleIssues = [...errors, ...failures];
  let visibleBlockers = blockerSections(blocked);
  if (!expanded) {
    const issueLimit = MAX_AUTOMATIC_SECTIONS - Number(blocked.length > 0);
    visibleIssues = visibleIssues.slice(0, issueLimit);
    visibleBlockers = visibleBlockers.slice(0, MAX_AUTOMATIC_SECTIONS - visibleIssues.length);
  }
  for (const result of [...visibleIssues, ...visibleBlockers]) {
    report.append("\n\n");
    if (expanded) {
      report.detail(result, { compact: true, transcript: true });
      continue;
    }
    report.row(result.status, result.label ?? result.id);
    const lines = [];
    if (result.lintVerdicts) {
      appendAutomaticPreview(lines, result.lintVerdicts, 4);
    } else {
      appendAutomaticPreview(lines, result.summary, 1);
      appendAutomaticPreview(lines, result.evidence, 2);
      appendAutomaticPreview(lines, result.nextCheck, 1);
    }
    if (lines.length) report.append(`\n${lines.join("\n")}`);
  }
  const shownBlockers = visibleBlockers.reduce((total, section) => total + section.count, 0);
  const hidden = attention - visibleIssues.length - shownBlockers;
  if (hidden) report.append(`\n\n${hidden} more ${hidden === 1 ? "check needs" : "checks need"} attention`);
  return report.finish(results, durationMs);
}

export function formatVerificationInventory({ checks, blockedResults }) {
  const lines = ["Verifier checks:", `discovered: ${checks.length}`];

  for (const check of checks) {
    const mode = check.mode === "agentic" ? " [agentic]" : "";
    lines.push(`${check.id}${mode} — ${check.label}: ${check.description}`);
  }

  if (blockedResults.length > 0) {
    lines.push(formatVerificationResults(blockedResults));
  }

  if (checks.length === 0 && blockedResults.length === 0) {
    lines.push("none installed");
  }

  return lines.join("\n");
}

export function formatRunTimings(runs, launcher) {
  if (!runs.length) {
    return "No recorded verification runs in this working directory.";
  }

  const now = Date.now();
  const report = [];
  for (const run of runs) {
    const started = new Date(run.startedAt).toISOString();
    const lines = [`${started}  ${run.command} (run ${run.id})`];
    if (run.cancellationSignal) {
      lines.push(
        `  Cancelled after ${formatDuration(run.cancelledAfterMs)} (${run.cancellationSignal}); full run unknown.`,
      );
    } else if (run.coordinatorMs === null) {
      const elapsed = formatDuration(Math.max(0, now - run.startedAt));
      lines.push(`  Coordinator finish not observed; full run unknown. Wall-clock since run start: ${elapsed}.`);
    } else {
      const full = run.fullRunMs === null ? "completion not observed" : formatDuration(run.fullRunMs);
      lines.push(`  Coordinator: ${formatDuration(run.coordinatorMs)}; full run: ${full}`);
    }

    for (const check of run.checks) {
      lines.push(formatCheckTiming(check, now));
      if (check.status === "PENDING" && check.requestId && !check.finalStatus) {
        lines.push(`    Reviewer action: ${resumeReviewCommand(check.requestId, launcher)}`);
      }
    }

    if (run.coordinatorMs !== null && !run.checks.length) {
      lines.push("  No checks selected.");
    }

    report.push(lines.join("\n"));
  }

  return report.join("\n\n");
}

function formatCheckTiming(check, now) {
  let outcome = check.status;
  let detail = "not timed";
  if (check.status === "STARTED") {
    const elapsed = formatDuration(Math.max(0, now - check.startedAt));
    detail = `${elapsed} wall-clock since observed start; outcome unknown`;
  } else if (check.durationMs !== null) {
    detail = formatDuration(check.durationMs);
  }

  if (check.finalStatus) {
    outcome += ` → ${check.finalStatus} at +${formatDuration(check.elapsedMs)}`;
  }

  if (check.timedOut) {
    detail += "; execution budget exhausted";
  }

  if (check.timeoutMs !== undefined) {
    detail += `; execution budget: ${formatDuration(check.timeoutMs)}`;
  }

  return `  ${check.id}: ${outcome} (${detail})`;
}

function formatDuration(ms) {
  if (ms < 1_000) {
    return `${ms} ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1_000).toFixed(2)} s`;
  }
  return `${Math.floor(ms / 60_000)} min ${Math.floor((ms % 60_000) / 1_000)} s`;
}
