import { createHash } from "node:crypto";
import { fstatSync } from "node:fs";
import { readdir, readlink } from "node:fs/promises";
import { styleText } from "node:util";

import { composeFindingsReport, retainFindingsResults } from "#root/omp-plugin/findings-report.js";
import { publishAgentReport } from "#root/omp-plugin/agent-run-report.js";
import {
  formatOnDemandReport,
  formatAgentRunReport,
  formatManualRunPanel,
  formatVerificationResults,
  isFailureReportResult,
} from "#root/omp-plugin/reporters.js";
import { recordSemanticReviewPage } from "#root/omp-plugin/semantic-evaluations.js";
import {
  buildSemanticReviewPage,
  formatSemanticReviewPage,
  serializeSemanticReviewResults,
} from "#root/omp-plugin/semantic-review-pages.js";
import { revalidateVerificationResults } from "#root/omp-plugin/verification-freshness.js";

const terminalStyles = { accent: "cyan", strong: "bold", success: "green", error: "red", warning: "yellow" };
const nativeReport = process.env.OMP_VERIFIER_NATIVE_REPORT === "1";
delete process.env.OMP_VERIFIER_NATIVE_REPORT;

// OMP captures both streams through one pipe. A shell pipeline, file or
// command substitution belongs to the caller even with the same tool ID.
async function directBashOutput() {
  const output = fstatSync(1);
  if (!output.isFIFO() || output.ino !== fstatSync(2).ino) return false;

  const pid = process.env.OMP_BASH_SESSION.split("@").at(-1);
  if (!/^\d+$/.test(pid)) return false;
  const directory = `/proc/${pid}/fd`;
  const descriptors = await readdir(directory);
  for (const fd of descriptors) {
    const target = await readlink(`${directory}/${fd}`).catch(() => undefined);
    if (target === `pipe:[${output.ino}]`) return true;
  }
  return false;
}

function panelIdentity(directory, { id, scope }, { collection, selectedTarget }) {
  // Frozen runs may execute in a disposable checkout. Identify the caller's
  // selection, not that temporary directory or the check's current verdict.
  if (collection) {
    return JSON.stringify([directory, id, "collection", collection.repo, collection.target]);
  }
  let reviewScope = scope?.reviewScope;
  if (reviewScope == null && selectedTarget?.commit) {
    reviewScope = "commit";
  }
  const headCommit = scope?.headCommit ?? selectedTarget?.commit;
  let changedPaths = scope?.changedPaths;
  if (changedPaths == null && typeof selectedTarget === "string") {
    changedPaths = [selectedTarget];
  }
  return JSON.stringify([directory, id, reviewScope, headCommit, scope?.baseCommit, changedPaths]);
}

function panelUpdates(results, presentation, reporter) {
  const directory = process.cwd();
  // Keep passing files for collection coverage even when only failures are displayed.
  const groups = new Map();
  for (const result of results) {
    const identity = panelIdentity(directory, result, presentation);
    const group = groups.get(identity);
    if (group) {
      group.push(result);
    } else {
      groups.set(identity, [result]);
    }
  }

  const updates = [];
  for (const [identity, group] of groups) {
    const key = createHash("sha256").update(identity).digest("hex");
    const quiet = group.every(
      ({ status, stale }) => !stale && (status === "PASS" || (reporter === "json" && status === "PENDING")),
    );
    if (quiet) {
      updates.push({ key, report: null });
    } else if (group.some((result) => result.stale || isFailureReportResult(result))) {
      const report = formatAgentRunReport(group, { ...presentation, targetDirectory: directory });
      if (report) {
        updates.push({ key, report });
      }
    }
  }
  return updates;
}

function renderRunReport(report) {
  if (!report) return "";
  if (nativeReport) return JSON.stringify(report);
  const { text, styles } = report;
  if (!process.stdout.isTTY || process.env.NO_COLOR || process.env.TERM === "dumb") return text;

  let output = "";
  let cursor = 0;
  for (const { start, end, color } of styles) {
    output += text.slice(cursor, start) + styleText(terminalStyles[color], text.slice(start, end));
    cursor = end;
  }
  return output + text.slice(cursor);
}

export function writeJson(value, { pretty = false } = {}) {
  const output = JSON.stringify(value, null, pretty ? 2 : undefined);
  process.stdout.write(`${output}\n`);
}

export async function writeResults(results, options) {
  return writeFinalResults(await revalidateVerificationResults(results), options);
}

export async function writeFinalResults(
  results,
  {
    reporter = "json",
    failuresOnly = false,
    pageIndex = 0,
    review = false,
    inlineReviewPage = true,
    backgroundReport = false,
    cwd = process.cwd(),
    onDemandReport,
  } = {},
) {
  if (process.env.OMP_VERIFIER_GENERATION) {
    const generation = JSON.parse(process.env.OMP_VERIFIER_GENERATION);
    results = results.map((result) => ({
      ...result,
      generation,
    }));
  }

  const hasFailures = results.some(
    ({ stale, status }) => stale || status === "ERROR" || status === "FAIL" || status === "BLOCKED",
  );
  let reported = results;
  if (failuresOnly) {
    reported = results.filter(isFailureReportResult);
  }

  const agentRun = Boolean(
    onDemandReport && !nativeReport && process.env.OMP_BASH_SESSION && process.env.PI_TOOL_CALL_ID,
  );
  let presentation;
  if (onDemandReport) {
    const durationMs = Math.round(performance.now() - onDemandReport.startedAt);
    presentation = { ...onDemandReport, durationMs, failuresOnly, agentRun };
  }
  const rows = onDemandReport?.collection ? results : reported;

  let output;
  let reviewPage;
  if (backgroundReport && presentation) {
    const report = formatManualRunPanel(results, presentation);
    if (report) {
      output = JSON.stringify(report);
    } else {
      const text = results.length ? "No checks matched --failures-only." : "No applicable checks.";
      const completion = { text, styles: [] };
      output = JSON.stringify({ preview: completion, expanded: completion });
    }
  } else if (
    inlineReviewPage &&
    reporter === "text" &&
    reported.length === 1 &&
    reported[0].reviewRequest &&
    reported[0].status !== "ERROR"
  ) {
    const result = reported[0];
    let currentPageIndex = pageIndex;
    if (result.evaluation?.supersededBy) currentPageIndex = 0;
    else if (result.reviewProgress?.nextPage !== undefined) currentPageIndex = result.reviewProgress.nextPage;

    reviewPage = result.reviewPage ?? buildSemanticReviewPage(result, currentPageIndex);
    output = formatSemanticReviewPage(reviewPage, {
      resumed: result.reviewPage !== undefined,
    });
  } else if (reporter !== "text") {
    const publicResults = reported.map((result) => {
      if (!result.freshness) return result;
      const publicResult = { ...result };
      delete publicResult.freshness;
      return publicResult;
    });
    output = review ? serializeSemanticReviewResults(publicResults) : JSON.stringify(publicResults);
  }

  if (agentRun) {
    const updates = panelUpdates(results, presentation, reporter);
    let retained = false;
    if (updates.length) {
      retained = await publishAgentReport(updates);
    }
    const actionable = updates.some(({ report }) => report);
    if (
      retained &&
      actionable &&
      reporter === "text" &&
      !reviewPage &&
      !reported.some((result) => result.reviewRequest)
    ) {
      const direct = await directBashOutput().catch(() => false);
      if (direct) {
        output = "Use --reporter json for full execution evidence.";
      }
    }
  }

  if (!backgroundReport && reporter === "text" && output === undefined) {
    if (onDemandReport) {
      output = renderRunReport(formatOnDemandReport(rows, presentation));
    } else {
      output = formatVerificationResults(reported);
    }
  }

  if (output) {
    await new Promise((resolve, reject) => {
      process.stdout.write(`${output}\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    if (reviewPage && reported[0].status === "PENDING") {
      await recordSemanticReviewPage({
        cwd,
        page: reviewPage,
      });
    }
    if (!backgroundReport && process.env.OMP_VERIFIER_RETAIN_FINDINGS === "1") {
      await retainFindingsForAdvice(reported, reporter);
    }
  }
  process.exitCode = hasFailures ? 1 : 0;
}

async function retainFindingsForAdvice(results, reporter) {
  let captures;
  try {
    captures = await retainFindingsResults(results);
  } catch {
    process.stderr.write(
      "Verifier findings capture unavailable in this OMP profile; use the original results above.\n",
    );
    return;
  }

  for (const { id, checkId } of captures) {
    process.stderr.write(`Verifier findings capture ${id} (${checkId})\n`);
  }

  if (reporter !== "text" || results.length !== 1 || captures.length !== 1) return;
  const [result] = results;
  if (result.evaluation?.mode !== "agentic" || result.scope?.baseCommit) return;

  try {
    const report = await composeFindingsReport([{ captures: [captures[0].id] }]);
    process.stderr.write(`Single-check blocker note:\n${report.note}\n`);
  } catch {
    process.stderr.write("Single-check report unavailable; use the original result above.\n");
  }
}
