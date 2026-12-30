import { registerAgentReports } from "#root/omp-plugin/agent-run-report.js";
import { formatAutomaticEditReport } from "#root/omp-plugin/reporters.js";
import { REPORT_DETAILS_HINT, createInlineReportRenderer } from "#root/omp-plugin/tern-report.js";

const REPORT_TYPE = "verifier-automatic";
const transcriptOnly = new WeakSet();

export function showAutomaticReport(pi, results, { tier, durationMs }) {
  const preview = formatAutomaticEditReport(results, { tier, durationMs });
  if (!preview) return;

  const expanded = formatAutomaticEditReport(results, { tier, durationMs, expanded: true });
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
      message.content += REPORT_DETAILS_HINT;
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

  const heading = "Verifier · On demand";
  const preview = { text: `${heading}\n${reports.length} check scopes need attention`, styles: [] };
  let text = "";
  const styles = [];
  for (const { expanded } of reports) {
    if (text) {
      text += "\n\n";
    }
    const offset = text.length;
    for (const { start, end, color } of expanded.styles) {
      styles.push({ start: offset + start, end: offset + end, color });
    }
    text += expanded.text;
  }
  const expanded = { text, styles };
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
