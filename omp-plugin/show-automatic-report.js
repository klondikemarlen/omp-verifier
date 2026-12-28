import { registerAgentReports } from "#root/omp-plugin/agent-run-report.js";
import { formatAutomaticEditReport } from "#root/omp-plugin/reporters.js";

const REPORT_TYPE = "verifier-automatic";

export function showAutomaticReport(pi, results, { tier, durationMs }) {
  const preview = formatAutomaticEditReport(results, { tier, durationMs });
  if (!preview) return;

  const expanded = formatAutomaticEditReport(results, { tier, durationMs, expanded: true });
  showExpandableReport(pi, REPORT_TYPE, preview, expanded);
}

function showExpandableReport(pi, customType, preview, expanded) {
  pi.sendMessage(
    {
      customType,
      content: `${preview.text}\nCtrl+O · Show details`,
      excludeFromContext: true,
      details: { expanded: expanded.text, previewStyles: preview.styles, expandedStyles: expanded.styles },
      display: true,
    },
    { triggerTurn: false },
  );
}

function showAgentRunPanel(pi, reports, omitted) {
  if (reports.length === 1 && !omitted) {
    const [{ preview, expanded, runs }] = reports;
    const repeatNote = runs > 1 ? `\nRepeated ${runs} times; showing the first run.` : "";
    showExpandableReport(
      pi,
      "verifier-run",
      { ...preview, text: preview.text + repeatNote },
      { ...expanded, text: expanded.text + repeatNote },
    );
    return;
  }

  const heading = "Verifier · On demand";
  const count = reports.reduce((total, report) => total + report.runs, omitted);
  const preview = { text: `${heading}\n${count} verification runs need attention`, styles: [] };
  let text = "";
  const styles = [];
  for (const { expanded, runs } of reports) {
    if (text) {
      text += "\n\n";
    }
    const offset = text.length;
    for (const { start, end, color } of expanded.styles) {
      styles.push({ start: offset + start, end: offset + end, color });
    }
    text += expanded.text;
    if (runs > 1) {
      text += `\nRepeated ${runs} times; showing the first run.`;
    }
  }
  if (omitted) {
    text += `\n\n${omitted} more in Bash output.`;
  }
  const expanded = { text, styles };
  showExpandableReport(pi, "verifier-run", preview, expanded);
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
  registerAgentReports(pi, pi.pi.getAgentDir(), (reports, omitted) => showAgentRunPanel(pi, reports, omitted));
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
