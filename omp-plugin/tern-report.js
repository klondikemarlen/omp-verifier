export const REPORT_DETAILS_HINT = "\nCtrl+O · Show details";

// OMP owns the inline surface and negotiates TSP. The same JSX is painted by
// its text backend when native surfaces are unavailable.
export function createInlineReportRenderer({ jsx, signal }) {
  function reportText(text, styles, key) {
    return jsx("text", { key, spans: reportSpans(text, styles), wrap: "word" });
  }

  return function renderInlineReport(message, options) {
    const { content, details } = message;
    if (typeof content !== "string") return;

    const { expanded, expandedStyles, previewStyles } = details ?? {};
    const card = { role: "verifier.report" };
    if (typeof expanded !== "string") {
      return jsx("card", { ...card, children: reportText(content, previewStyles) });
    }

    const open = signal(options.expanded);
    const preview = content.endsWith(REPORT_DETAILS_HINT) ? content.slice(0, -REPORT_DETAILS_HINT.length) : content;
    const summary = reportText(preview, previewStyles, "preview");
    return jsx("card", {
      ...card,
      children: [
        () => (open() ? undefined : summary),
        jsx("section", {
          key: "details",
          head: "Details · Ctrl+O",
          collapsible: true,
          collapsed: () => !open(),
          onToggle: (collapsed) => open.set(!collapsed),
          children: reportText(expanded, expandedStyles),
        }),
      ],
    });
  };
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
