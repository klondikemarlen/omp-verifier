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
register(`data:text/javascript,${encodeURIComponent(`
  export function resolve(specifier, context, nextResolve) {
    if (specifier === "@oh-my-pi/pi-tui") {
      return { url: ${JSON.stringify(uiModule)}, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
`)}`);

test("demo cycles through labeled sample findings and closes without sending advice", async t => {
  const agentDir = await mkdtemp(join(tmpdir(), "omp-verifier-demo-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  let verifier;
  await verifierPlugin({
    pi: { getAgentDir: () => agentDir },
    setLabel() {},
    on() {},
    registerCommand(_name, command) { verifier = command; },
    registerMessageRenderer() {},
    sendMessage() { assert.fail("Demo should not add a transcript message"); },
  });

  for (const closeKey of ["escape", "enter", "ctrl+c"]) {
    await verifier.handler("demo", {
      agentDir,
      hasUI: true,
      mode: "tui",
      cwd: agentDir,
      ui: {
        notify(message) { assert.fail(message); },
        custom(factory) {
          let closed = false;
          const view = factory(undefined, undefined, undefined, () => { closed = true; });
          const [title, controls, finding, notice] = view.children;
          assert.equal(title.spans()[0].t, "Verifier demo — sample 1/2: FAIL");
          assert.match(finding.text(), /^SAMPLE — not a project finding\nFAIL demo:fail\n/);
          assert.match(finding.text(), /unused variable was found/);
          assert.match(controls.spans.map(span => span.t).join(""), /\[Tab\] Next sample +\[Esc\] \/ \[Enter\] Close/);
          assert.match(notice.text, /PASS is normally silent, not proof of success/);

          assert.equal(view.onKey({ id: "tab", kind: "press" }), true);
          assert.equal(title.spans()[0].t, "Verifier demo — sample 2/2: BLOCKED");
          assert.match(finding.text(), /^SAMPLE — not a project finding\nBLOCKED demo:blocked\n/);
          assert.match(finding.text(), /required development dependency was unavailable/);
          assert.equal(view.onKey({ id: "tab", kind: "release" }), false);
          assert.equal(title.spans()[0].t, "Verifier demo — sample 2/2: BLOCKED");

          assert.equal(view.onKey({ id: "tab", kind: "press" }), true);
          assert.equal(title.spans()[0].t, "Verifier demo — sample 1/2: FAIL");
          assert.equal(closed, false);
          assert.equal(view.onKey({ id: closeKey, kind: "press" }), true);
          assert.equal(closed, true);
        },
      },
    });
  }
});
