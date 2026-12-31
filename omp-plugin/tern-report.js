export const REPORT_DETAILS_HINT = "\nCtrl+O · Show details";

// OMP owns the inline surface and negotiates TSP. The same JSX is painted by
// its text backend when native surfaces are unavailable.
export function createInlineReportRenderer({ jsx, signal }) {
  function reportText(text, styles, key) {
    const spans = reportSpans(text, styles);
    return jsx("text", { key, spans, wrap: "word" });
  }

  return function renderInlineReport(message, options) {
    const { content, details } = message;
    if (typeof content !== "string") return;

    const { expanded, expandedStyles, previewStyles } = details ?? {};
    const card = { role: "verifier.report" };
    if (typeof expanded !== "string") {
      const children = reportText(content, previewStyles);
      return jsx("card", { ...card, children });
    }

    const open = signal(options.expanded);
    let preview = content;
    if (content.endsWith(REPORT_DETAILS_HINT)) {
      preview = content.slice(0, -REPORT_DETAILS_HINT.length);
    }
    const summary = reportText(preview, previewStyles, "preview");
    const body = reportText(expanded, expandedStyles);
    const section = jsx("section", {
      key: "details",
      head: "Details · Ctrl+O",
      collapsible: true,
      collapsed: () => !open(),
      onToggle: (collapsed) => open.set(!collapsed),
      children: body,
    });
    return jsx("card", {
      ...card,
      children: [() => (open() ? undefined : summary), section],
    });
  };
}

export function reportSpans(text, styles = []) {
  const spans = [];
  let cursor = 0;
  for (const { start, end, color } of styles) {
    if (start > cursor) {
      spans.push({ t: text.slice(cursor, start) });
    }
    spans.push({ t: text.slice(start, end), s: color });
    cursor = end;
  }
  spans.push({ t: text.slice(cursor) });
  return spans;
}
