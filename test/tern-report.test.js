import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

import { registerReportRenderers, showAutomaticReport, showReport } from "#root/omp-plugin/show-automatic-report.js";
import { createInlineReportRenderer } from "#root/omp-plugin/tern-report.js";

function captureReports() {
  const sent = [];
  const renderers = new Map();
  const pi = {
    pi: { getAgentDir: () => "/fixture" },
    on() {},
    registerMessageRenderer: (name, renderer) => renderers.set(name, renderer),
    sendMessage: (message, options) => sent.push({ message, options }),
  };
  return { pi, sent, renderers };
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

test("when the disclosure toggles, the inline report switches between details and preview", () => {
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
  assert.equal(text(preview()), "Lint failed\nReview blocked");
  assert.equal(details.props.collapsed(), true);

  // Act
  details.props.onToggle(false);

  // Assert
  assert.equal(preview(), undefined);
  assert.equal(details.props.collapsed(), false);
  assert.equal(text(details.props.children), "FAIL fixture:lint\nBLOCKED fixture:review");

  // Act
  details.props.onToggle(true);

  // Assert
  assert.equal(details.props.collapsed(), true);
  assert.equal(text(preview()), "Lint failed\nReview blocked");
});

function withoutTui(t) {
  let attempted = false;
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name !== "@oh-my-pi/pi-tui") return next(name, context);
      attempted = true;
      throw new Error("TUI unavailable");
    },
  });
  t.after(() => hooks.deregister());
  return () => attempted;
}

test("when the optional TUI module is absent, the transcript retains the manual report", async (t) => {
  // Arrange
  const { pi, sent, renderers } = captureReports();
  const attempted = withoutTui(t);

  // Act
  await registerReportRenderers(pi);
  showReport(pi, { text: "Verifier · Manual run\nPASS fixture:lint", styles: [] });

  // Assert
  assert.equal(attempted(), true);
  assert.equal(renderers.size, 0);
  assert.deepEqual(
    sent.map(({ message }) => message.content),
    ["Verifier · Manual run\nPASS fixture:lint"],
  );
});

test("when disclosure is unavailable, the transcript shows the complete verdict once", async (t) => {
  // Arrange
  const { pi, sent, renderers } = captureReports();
  const attempted = withoutTui(t);

  // Act
  await registerReportRenderers(pi);
  showReport(
    pi,
    { text: "Review blocked", styles: [] },
    { text: "BLOCKED fixture:review\nMissing source", styles: [] },
  );

  // Assert
  assert.equal(attempted(), true);
  assert.equal(renderers.size, 0);
  assert.equal(sent.length, 1);
  const [{ message, options }] = sent;
  assert.equal(message.content, "BLOCKED fixture:review\nMissing source");
  assert.equal(message.display, true);
  assert.equal(message.excludeFromContext, true);
  assert.equal(options.triggerTurn, false);
});

async function registerInlineHost(t, pi) {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name !== "@oh-my-pi/pi-tui") return next(name, context);
      const module = `
        export function jsx(kind, props) { return { kind, props }; }
        export function signal(value) {
          const read = () => value;
          read.set = next => { value = next; };
          return read;
        }
      `;
      const url = `data:text/javascript,${encodeURIComponent(module)}`;
      return { url, shortCircuit: true };
    },
  });
  t.after(() => hooks.deregister());
  await registerReportRenderers(pi);
}

test("when automatic checks error, fail or are blocked, one display-only message distinguishes them", async (t) => {
  // Arrange
  const { pi, sent } = captureReports();
  await registerInlineHost(t, pi);
  const results = [
    { id: "fixture:lint", status: "FAIL", summary: "Lint failed" },
    { id: "fixture:review", status: "BLOCKED", summary: "Review blocked" },
    {
      id: "fixture:capture",
      status: "ERROR",
      summary: "Evidence capture failed",
      evidence: "The capture process exited unexpectedly.",
      nextCheck: "Recapture the evidence before reviewing.",
    },
  ];

  // Act
  showAutomaticReport(pi, results, { tier: "quality", durationMs: 250 });

  // Assert
  assert.equal(sent.length, 1);
  const [{ message, options }] = sent;
  assert.equal(options.triggerTurn, false);
  assert.equal(message.display, true);
  assert.equal(message.customType, "verifier-automatic");
  assert.equal(message.excludeFromContext, true);
  assert.match(message.content, /^ERROR Verifier · Automatic edit · Quality/);
  assert.match(message.content, /ERROR fixture:capture/);
  assert.match(message.content, /Recapture the evidence before reviewing\./);
  assert.match(message.content, /FAIL fixture:lint[\s\S]*BLOCKED fixture:review/);
  assert.match(message.content, /1 error \| 1 failed \| 1 blocked \(3\)/);
});

test("when automatic details open, the registered card reveals both verdicts", async (t) => {
  // Arrange
  const { pi, sent, renderers } = captureReports();
  await registerInlineHost(t, pi);
  const results = [
    { id: "fixture:lint", status: "FAIL", summary: "Lint failed" },
    { id: "fixture:review", status: "BLOCKED", summary: "Review blocked" },
  ];
  const changedPaths = new Set(["test/answer.test.js"]);

  // Act
  showAutomaticReport(pi, results, { tier: "quality", durationMs: 250, changedPaths });
  const [{ message }] = sent;
  const card = renderers.get(message.customType)(message, { expanded: false });
  const [preview, details] = card.props.children;

  // Assert
  assert.equal(card.kind, "card");
  assert.equal(details.props.collapsed(), true);
  assert.equal(
    text(preview()),
    "FAIL Verifier · Automatic edit · Quality\nFile     test/answer.test.js\n\n× FAIL fixture:lint\n  Lint failed\n\n! BLOCKED fixture:review\n  Review blocked\n\n  Checks  1 failed | 1 blocked (2)\nDuration  250 ms",
  );

  // Act
  details.props.onToggle(false);

  // Assert
  assert.equal(preview(), undefined);
  assert.equal(details.props.collapsed(), false);
  assert.equal(
    text(details.props.children),
    "FAIL Verifier · Automatic edit · Quality\nFile     test/answer.test.js\n\nFAIL fixture:lint\n  Lint failed\n\nBLOCKED fixture:review\n  Review blocked\n\n  Checks  1 failed | 1 blocked (2)\nDuration  250 ms",
  );
});

test("when a manual report has details, one display message carries the verdict", async (t) => {
  // Arrange
  const { pi, sent } = captureReports();
  await registerInlineHost(t, pi);

  // Act
  showReport(pi, { text: "Verifier · Manual run", styles: [] }, { text: "FAIL fixture:lint", styles: [] });

  // Assert
  assert.equal(sent.length, 1);
  const [{ message }] = sent;
  assert.equal(message.customType, "verifier-run");
  assert.equal(message.display, true);
  assert.equal(message.content, "Verifier · Manual run");
  assert.equal(message.excludeFromContext, true);
  assert.equal(message.details.expanded, "FAIL fixture:lint");
});

test("when a manual result has details, one registered card reveals its verdict", async (t) => {
  // Arrange
  const { pi, sent, renderers } = captureReports();
  await registerInlineHost(t, pi);

  // Act
  showReport(pi, { text: "Verifier · Manual run", styles: [] }, { text: "FAIL fixture:lint", styles: [] });
  const [{ message }] = sent;
  const card = renderers.get(message.customType)(message, { expanded: false });
  const [preview, details] = card.props.children;

  // Assert
  assert.equal(card.kind, "card");
  assert.equal(text(preview()), "Verifier · Manual run");
  assert.equal(details.props.collapsed(), true);

  // Act
  details.props.onToggle(false);

  // Assert
  assert.equal(preview(), undefined);
  assert.equal(details.props.collapsed(), false);
  assert.equal(text(details.props.children), "FAIL fixture:lint");
});
