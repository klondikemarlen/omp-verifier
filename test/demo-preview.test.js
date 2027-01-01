import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import verifierPlugin from "#root/omp-plugin/index.js";

// The standalone Node test runner does not bundle OMP's UI package.
const uiModule = `data:text/javascript,${encodeURIComponent(`
  export function jsx(kind, props) {
    return { kind, ...props };
  }
  export function signal(value) {
    const read = () => value;
    read.set = next => { value = next; };
    return read;
  }
`)}`;
register(
  `data:text/javascript,${encodeURIComponent(`
  export function resolve(specifier, context, nextResolve) {
    if (specifier === "@oh-my-pi/pi-tui") {
      return { url: ${JSON.stringify(uiModule)}, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
`)}`,
);

test("when previewing reports, switches between automatic and on-demand samples without publishing findings", async (t) => {
  // Arrange
  const agentDir = await mkdtemp(join(tmpdir(), "omp-verifier-demo-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  let verifier;
  await verifierPlugin({
    pi: { getAgentDir: () => agentDir },
    setLabel() {},
    on() {},
    registerCommand(_name, command) {
      verifier = command;
    },
    registerMessageRenderer() {},
    sendMessage() {
      assert.fail("Demo should not add a transcript message");
    },
  });

  // Act
  for (const closeKey of ["escape", "enter", "ctrl+c"]) {
    await verifier.handler("demo", {
      agentDir,
      hasUI: true,
      mode: "tui",
      cwd: agentDir,
      ui: {
        notify(message) {
          assert.fail(message);
        },
        custom(factory) {
          let closed = false;
          const view = factory(undefined, undefined, undefined, () => {
            closed = true;
          });
          const [title, controls, finding] = view.children;
          const report = () =>
            finding
              .spans()
              .map((span) => span.t)
              .join("");

          // Assert
          assert.match(title.spans()[0].t, /Automatic · Sample only/);
          assert.match(report(), /FAIL Verifier · Automatic edit · Balanced[\s\S]+test\/project-format.test.js:41/);
          assert.match(report(), /BLOCKED Project formatting[\s\S]+Restore project dependencies/);
          assert.doesNotMatch(report(), /PASS Project lint/);
          assert.match(
            controls.spans.map((span) => span.t).join(""),
            /\[Tab\] Next sample +\[Esc\] \/ \[Enter\] Close/,
          );

          assert.equal(view.onKey({ id: "tab", kind: "press" }), true);
          assert.match(title.spans()[0].t, /On demand · Sample only/);
          assert.match(report(), /PASS Project lint[\s\S]+Check details[\s\S]+1 failed \| 1 blocked \| 1 passed/);
          assert.equal(view.onKey({ id: "tab", kind: "release" }), false);
          assert.match(title.spans()[0].t, /On demand/);

          assert.equal(view.onKey({ id: "tab", kind: "press" }), true);
          assert.match(title.spans()[0].t, /Automatic/);
          assert.equal(closed, false);
          assert.equal(view.onKey({ id: closeKey, kind: "press" }), true);
          assert.equal(closed, true);
        },
      },
    });
  }
});
