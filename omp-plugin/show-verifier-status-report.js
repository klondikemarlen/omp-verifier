const STATUS_REPORT_TYPE = "verifier-status";

export function showVerifierStatusReport(pi, ctx, { title, lines }) {
  const content = [title, ...lines].join("\n");
  if (typeof pi.sendMessage !== "function" || ctx.hasUI === false) {
    return ctx.ui.notify(content, "info");
  }

  pi.sendMessage({
    customType: STATUS_REPORT_TYPE,
    content,
    details: { title, lines },
    display: true,
    attribution: "user",
  }, { triggerTurn: false });
}

export async function registerVerifierStatusReport(pi) {
  let jsx;
  try {
    ({ jsx } = await import("@oh-my-pi/pi-tui"));
  } catch {
    // Outside the host, the saved status text does not need a renderer.
    return;
  }

  if (typeof jsx !== "function") {
    return;
  }

  pi.registerMessageRenderer(STATUS_REPORT_TYPE, message => {
    const { title, lines } = message.details ?? {};
    if (typeof title !== "string" || !Array.isArray(lines)) {
      return undefined;
    }

    return jsx("card", {
      children: [
        jsx("text", { spans: [{ t: title, s: "accent strong" }], wrap: "word" }),
        ...lines.map(line => renderStatusLine(jsx, line)),
      ],
    });
  });
}

function renderStatusLine(jsx, line) {
  const separator = line.indexOf(": ");
  if (separator < 0) {
    return jsx("text", { text: line, wrap: "word" });
  }

  return jsx("text", {
    spans: [
      { t: line.slice(0, separator + 1), s: "strong" },
      { t: line.slice(separator + 1) },
    ],
    wrap: "word",
  });
}

export default showVerifierStatusReport;
