import assert from "node:assert/strict";
import { test } from "node:test";

import { registerReportRenderers, showAutomaticReport, showReport } from "#root/omp-plugin/show-automatic-report.js";
import { createInlineReportRenderer } from "#root/omp-plugin/tern-report.js";

function captureReports() {
  const sent = [];
  const pi = { sendMessage: (message, options) => sent.push({ message, options }) };
  return { pi, sent };
}

const render = createInlineReportRenderer({
  jsx: (kind, props) => ({ kind, props }),
  signal(value) {
    const read = () => value;
    read.set = (next) => {
      value = next;
    };
    return read;
  },
});

function text(node) {
  return node.props.spans.map(({ t }) => t).join("");
}

test("automatic failures share one display-only message", () => {
  // Arrange
  const { pi, sent } = captureReports();

  // Act
  showAutomaticReport(
    pi,
    [
      { id: "fixture:lint", status: "FAIL", summary: "Lint failed" },
      { id: "fixture:review", status: "BLOCKED", summary: "Review blocked" },
    ],
    { tier: "quality", durationMs: 250 },
  );

  // Assert
  assert.equal(sent.length, 1);
  const [{ message, options }] = sent;
  assert.equal(options.triggerTurn, false);
  assert.equal(message.excludeFromContext, true);
  assert.match(message.content, /Lint failed/);
  assert.match(message.content, /Review blocked/);
});

test("expanding and collapsing an inline report switches between details and preview", () => {
  // Arrange
  const message = {
    content: "Lint failed\nReview blocked",
    details: { expanded: "FAIL fixture:lint\nBLOCKED fixture:review" },
  };

  // Act
  const card = render(message, { expanded: false });

  // Assert
  assert.equal(card.kind, "card");
  const [preview, details] = card.props.children;
  assert.match(text(preview()), /Lint failed/);
  assert.equal(details.props.collapsed(), true);

  // Act
  details.props.onToggle(false);

  // Assert
  assert.equal(preview(), undefined);
  assert.equal(details.props.collapsed(), false);
  assert.match(text(details.props.children), /fixture:lint[\s\S]*fixture:review/);

  // Act
  details.props.onToggle(true);

  // Assert
  assert.equal(details.props.collapsed(), true);
  assert.match(text(preview()), /Review blocked/);
});

test("without the optional TUI module, a manual report remains readable in the transcript", async () => {
  // Arrange
  const { pi, sent } = captureReports();

  // Act
  await registerReportRenderers(pi);
  showReport(pi, { text: "Verifier · On demand\nPASS fixture:lint", styles: [] });

  // Assert
  assert.deepEqual(
    sent.map(({ message }) => message.content),
    ["Verifier · On demand\nPASS fixture:lint"],
  );
});

test("a manual result renders the same text in a single inline card", () => {
  const { pi, sent } = captureReports();
  showReport(pi, { text: "Verifier · On demand\nPASS fixture:lint", styles: [] });

  assert.deepEqual(
    sent.map(({ message }) => message.content),
    ["Verifier · On demand\nPASS fixture:lint"],
  );
  const [{ message }] = sent;
  const card = render(message, { expanded: false });
  assert.equal(card.kind, "card");
  assert.equal(text(card.props.children), message.content);
});
