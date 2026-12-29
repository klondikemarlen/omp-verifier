import { registerAgentReports } from "#root/omp-plugin/agent-run-report.js";
import { formatAutomaticEditReport } from "#root/omp-plugin/reporters.js";

const REPORT_TYPE = "verifier-automatic";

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
    message.content += "\nCtrl+O · Show details";
    message.excludeFromContext = true;
    details.expanded = expanded.text;
    details.expandedStyles = expanded.styles;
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
  let jsx;
  try {
    ({ jsx } = await import("@oh-my-pi/pi-tui"));
  } catch {
    // Headless consumers still receive the transcript payload.
    return;
  }
  function renderReport(message, options) {
    const expanded = options.expanded && typeof message.details?.expanded === "string";
    const text = expanded ? message.details.expanded : message.content;
    if (typeof text !== "string") return;
    const styles = expanded ? message.details?.expandedStyles : message.details?.previewStyles;
    const spans = reportSpans(text, styles);
    return jsx("card", { children: [jsx("text", { spans, wrap: "word" })] });
  }

  pi.registerMessageRenderer(REPORT_TYPE, renderReport);
  pi.registerMessageRenderer("verifier-run", renderReport);
  registerAgentReports(pi, pi.pi.getAgentDir(), (reports) => showAgentRunPanel(pi, reports));
}

export function reportSpans(text, styles = []) {
  const spans = [];
  let cursor = 0;
  for (const { start, end, color } of styles) {
    if (start > cursor) spans.push({ t: text.slice(cursor, start) });
    spans.push({ t: text.slice(start, end), s: color });
    cursor = end;
  }
  spans.push({ t: text.slice(cursor) });
  return spans;
}
