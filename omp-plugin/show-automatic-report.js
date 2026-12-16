import { formatAutomaticEditReport } from "#root/omp-plugin/reporters.js";

const REPORT_TYPE = "verifier-automatic";

export function showAutomaticReport(pi, results, { tier, durationMs }) {
  const preview = formatAutomaticEditReport(results, { tier, durationMs });
  if (!preview) return;

  const expanded = formatAutomaticEditReport(results, { tier, durationMs, expanded: true });
  pi.sendMessage(
    {
      customType: REPORT_TYPE,
      content: preview.join("\n"),
      details: { expanded: expanded.join("\n") },
      display: true,
    },
    { triggerTurn: false },
  );
}

export async function registerAutomaticReport(pi) {
  let jsx;
  try {
    ({ jsx } = await import("@oh-my-pi/pi-tui"));
  } catch {
    // Headless consumers still receive the transcript payload.
    return;
  }
  pi.registerMessageRenderer(REPORT_TYPE, (message, { expanded }) => {
    const text = expanded ? message.details?.expanded : message.content;
    if (typeof text !== "string") return;
    return jsx("card", { children: [jsx("text", { text, wrap: "word" })] });
  });
}
