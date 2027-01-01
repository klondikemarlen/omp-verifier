import { registerAgentReports } from "#root/omp-plugin/agent-run-report.js";
import { formatAgentBatchReport, formatAutomaticEditReport } from "#root/omp-plugin/reporters.js";
import { createInlineReportRenderer } from "#root/omp-plugin/tern-report.js";

const REPORT_TYPE = "verifier-automatic";
const transcriptOnly = new WeakSet();

export function showAutomaticReport(pi, results, options) {
  const preview = formatAutomaticEditReport(results, options);
  if (!preview) return;

  const expanded = formatAutomaticEditReport(results, { ...options, expanded: true });
  showReport(pi, preview, expanded, REPORT_TYPE);
}

export function showReport(pi, preview, expanded, customType = "verifier-run") {
  const details = { previewStyles: preview.styles };
  const message = { customType, content: preview.text, details, display: true };
  if (expanded) {
    message.excludeFromContext = true;
    if (transcriptOnly.has(pi)) {
      message.content = expanded.text;
      details.previewStyles = expanded.styles;
    } else {
      details.expanded = expanded.text;
      details.expandedStyles = expanded.styles;
    }
  } else {
    message.attribution = "user";
  }
  return pi.sendMessage(message, { triggerTurn: false });
}

function showAgentRunPanel(pi, reports) {
  if (reports.length === 1) {
    const [{ preview, expanded }] = reports;
    showReport(pi, preview, expanded);
    return;
  }

  const { preview, expanded } = formatAgentBatchReport(reports);
  showReport(pi, preview, expanded);
}

export async function registerReportRenderers(pi) {
  let tui;
  try {
    tui = await import("@oh-my-pi/pi-tui");
  } catch {
    // No disclosure control is available. Deliver the full report once.
    transcriptOnly.add(pi);
    return;
  }

  transcriptOnly.delete(pi);
  const renderReport = createInlineReportRenderer(tui);
  pi.registerMessageRenderer(REPORT_TYPE, renderReport);
  pi.registerMessageRenderer("verifier-run", renderReport);
  registerAgentReports(pi, pi.pi.getAgentDir(), (reports) => showAgentRunPanel(pi, reports));
}
