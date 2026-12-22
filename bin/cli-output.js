import { styleText } from "node:util";

import { composeFindingsReport, retainFindingsResults } from "#root/omp-plugin/findings-report.js";
import { formatOnDemandReport, formatVerificationResults, isFailureReportResult } from "#root/omp-plugin/reporters.js";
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

export async function writeResults(
  results,
  {
    reporter = "json",
    failuresOnly = false,
    pageIndex = 0,
    review = false,
    inlineReviewPage = true,
    cwd = process.cwd(),
    onDemandReport,
  } = {},
) {
  const currentResults = await revalidateVerificationResults(results);
  if (currentResults !== results) {
    for (const [index, current] of currentResults.entries()) {
      const original = results[index];
      if (current === original || !original.collection) continue;

      current.collection = original.collection;
      current.scope = original.scope;
    }
  }
  results = currentResults;
  if (process.env.OMP_VERIFIER_GENERATION) {
    const generation = JSON.parse(process.env.OMP_VERIFIER_GENERATION);
    results = results.map((result) => ({
      ...result,
      generation,
    }));
  }

  const hasFailures = results.some((result) => result.stale || result.status === "FAIL" || result.status === "BLOCKED");
  let reported = results;
  if (failuresOnly) {
    reported = results.filter(isFailureReportResult);
  }

  let output;
  let reviewPage;
  if (inlineReviewPage && reporter === "text" && reported.length === 1 && reported[0]?.reviewRequest) {
    const result = reported[0];
    let currentPageIndex = pageIndex;
    if (result.evaluation?.supersededBy) currentPageIndex = 0;
    else if (result.reviewProgress?.nextPage !== undefined) currentPageIndex = result.reviewProgress.nextPage;

    reviewPage = result.reviewPage ?? buildSemanticReviewPage(result, currentPageIndex);
    output = formatSemanticReviewPage(reviewPage, {
      resumed: result.reviewPage !== undefined,
    });
  } else if (reporter === "text" && onDemandReport) {
    const report = formatOnDemandReport(onDemandReport.collection ? results : reported, {
      tier: onDemandReport.tier,
      labels: onDemandReport.labels,
      durationMs: Math.round(performance.now() - onDemandReport.startedAt),
      failuresOnly,
      collection: onDemandReport.collection,
    });
    output = renderRunReport(report);
  } else if (reporter === "text") {
    output = formatVerificationResults(reported);
  } else {
    const publicResults = reported.map((result) => {
      if (!result.freshness) return result;
      const publicResult = { ...result };
      delete publicResult.freshness;
      return publicResult;
    });
    output = review ? serializeSemanticReviewResults(publicResults) : JSON.stringify(publicResults);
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
    if (process.env.OMP_VERIFIER_RETAIN_FINDINGS === "1") {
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
