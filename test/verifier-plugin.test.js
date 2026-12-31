import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { discoverVerificationChecks } from "#root/omp-plugin/verification-catalog.js";
import { runAutomaticVerification, runInstalledVerificationChecks } from "#root/omp-plugin/verifications.js";

import verifierPlugin from "#root/omp-plugin/index.js";

const startupAgentDir = await mkdtemp(join(tmpdir(), "omp-verifier-startup-"));
const registrations = { commands: new Map(), events: new Map(), notices: [], messages: [] };
const pi = {
  pi: {
    getAgentDir() {
      return startupAgentDir;
    },
  },
  setLabel() {},
  on(event, handler) {
    registrations.events.set(event, handler);
  },
  registerCommand(name, command) {
    registrations.commands.set(name, command);
  },
  registerMessageRenderer() {},
  sendMessage(message, options) {
    registrations.messages.push({ message, options });
  },
};
const ctx = {
  ui: {
    notify(message, level) {
      registrations.notices.push({ message, level });
    },
  },
};

await verifierPlugin(pi);

const verifier = registrations.commands.get("verifier");
assert.deepEqual(
  verifier.getArgumentCompletions("").map((item) => item.label),
  ["status", "run", "checks", "mode", "tier", "demo"],
);
assert.deepEqual(
  verifier.getArgumentCompletions("run la").map((item) => item.value),
  ["run latest"],
);
assert.deepEqual(
  verifier.getArgumentCompletions('run "dir with spaces/file.js" --r').map((item) => item.value),
  ['run "dir with spaces/file.js" --rule='],
);
assert.deepEqual(verifier.getArgumentCompletions("run latest la"), []);
assert.deepEqual(
  verifier.getArgumentCompletions("run --rep").map((item) => item.value),
  ["run --repo"],
);
assert.deepEqual(verifier.getArgumentCompletions("run --repo la"), []);
assert.deepEqual(
  verifier.getArgumentCompletions("run latest --tier=q").map((item) => item.value),
  ["run latest --tier=quality"],
);

assert.equal(verifier.getArgumentCompletions("status --det")[0].value, "status --details");

test("when completing the Automatic opt-in, discloses profile scope, source sharing, and model costs", () => {
  // Arrange
  const prefix = "mode automatic --allow";

  // Act
  const completions = verifier.getArgumentCompletions(prefix);

  // Assert
  assert.deepEqual(completions, [
    {
      value: "mode automatic --allow-project-tools",
      label: "--allow-project-tools",
      description: "Project tools profile-wide; models get bounded source and may incur costs",
    },
  ]);
});

test("when completing a second Automatic option, does not offer a separate model permission", () => {
  // Arrange
  const prefix = "mode automatic --allow-project-tools --allow";

  // Act
  const completions = verifier.getArgumentCompletions(prefix);

  // Assert
  assert.deepEqual(completions, []);
});

const startupProject = join(startupAgentDir, "project");
await verifier.handler("", { ...ctx, cwd: startupProject });
const retainedStatus = registrations.messages.at(-1);
assert.equal(retainedStatus.message.customType, "verifier-status");
assert.equal(retainedStatus.message.display, true);
assert.equal(retainedStatus.message.attribution, "user");
assert.equal(retainedStatus.options.triggerTurn, false);
assert.equal(
  retainedStatus.message.content,
  [
    "Verifier status",
    "Mode: Manual",
    "Tier: Balanced",
    "After edits: Off",
    "Run now: /verifier run",
    "Model review: On demand only",
    "Details: /verifier status --details",
  ].join("\n"),
);
assert.ok(retainedStatus.message.content.split("\n").every((line) => line.length <= 80));
assert.equal(registrations.notices.length, 0);

await verifier.handler("status", { ...ctx, cwd: startupProject, hasUI: false });
assert.equal(registrations.notices.at(-1).message, retainedStatus.message.content);
assert.equal(registrations.messages.length, 1);

await verifier.handler("demo", { ...ctx, cwd: startupProject, hasUI: false });
assert.match(registrations.notices.at(-1).message, /^Verifier preview unavailable\.\n/);
assert.equal(registrations.messages.length, 1);

const registryRoot = await mkdtemp(join(tmpdir(), "omp-verifier-registry-"));
const registryPackageDirectory = join(registryRoot, "plugins", "node_modules");
await mkdir(registryPackageDirectory, { recursive: true });
await writeFile(
  join(registryRoot, "plugins", "package.json"),
  JSON.stringify({ name: "omp-plugins", dependencies: { "publisher-registry": "1.0.0" } }),
);

const verificationCwd = await mkdtemp(join(tmpdir(), "omp-verifier-check-cwd-"));
execFileSync("git", ["init", "--quiet"], { cwd: verificationCwd });
const activeTestPath = "tests/active/example.test.js";
await mkdir(join(verificationCwd, "tests", "active"), { recursive: true });
await writeFile(join(verificationCwd, activeTestPath), "export const fixture = true;\n");
const verificationPackageDirectory = await mkdtemp(join(tmpdir(), "omp-verifier-packages-"));
async function writeVerificationPackage(
  name,
  verifications,
  files = {},
  packageDirectory = verificationPackageDirectory,
) {
  const packagePath = join(packageDirectory, name);
  await mkdir(packagePath, { recursive: true });
  await writeFile(
    join(packagePath, "package.json"),
    JSON.stringify({ name, version: "1.0.0", omp: { extensions: ["./index.js"], verifications } }),
  );
  for (const [file, content] of Object.entries(files)) await writeFile(join(packagePath, file), content);
}

const jsonResult = (result, exitCode) =>
  `process.stdout.write(${JSON.stringify(JSON.stringify(result))});${exitCode === undefined ? "" : `\nprocess.exitCode = ${exitCode};`}\n`;
await writeVerificationPackage(
  "publisher-pass",
  [
    {
      id: "publisher-pass:check",
      label: "Pass check",
      description: "A passing check",
      entry: "./pass.mjs",
      pathTriggers: ["tests/**"],
    },
  ],
  { "pass.mjs": jsonResult({ status: "PASS", summary: "The check passed", evidence: "fixture passed" }) },
);
await writeVerificationPackage(
  "publisher-scoped",
  [
    {
      id: "publisher-scoped:check",
      label: "Scoped check",
      description: "A check that records selected paths",
      entry: "./scoped.mjs",
      executionScope: "changed-files",
      pathTriggers: ["tests/**"],
    },
  ],
  {
    "scoped.mjs":
      'const paths = process.env.OMP_VERIFIER_CHANGED_PATHS || "manual";\nprocess.stdout.write(JSON.stringify({ status: "PASS", summary: `Scoped paths: ${paths}`, evidence: paths }));\n',
  },
);
await writeVerificationPackage(
  "publisher-unrelated",
  [
    {
      id: "publisher-unrelated:check",
      label: "Unrelated check",
      description: "A check for source files only",
      entry: "./unrelated.mjs",
      pathTriggers: ["src/**"],
    },
  ],
  { "unrelated.mjs": jsonResult({ status: "PASS", summary: "The unrelated check passed" }) },
);
const piOnlyPackagePath = join(verificationPackageDirectory, "publisher-pi-only");
await mkdir(piOnlyPackagePath, { recursive: true });
await writeFile(
  join(piOnlyPackagePath, "package.json"),
  JSON.stringify({
    name: "publisher-pi-only",
    pi: { extensions: ["./index.js"] },
    omp: {
      verifications: [
        {
          id: "publisher-pi-only:check",
          label: "Pi-only check",
          description: "A pi-only plugin check",
          entry: "./pi-only.mjs",
          executionScope: "changed-files",
        },
      ],
    },
  }),
);
await writeFile(
  join(piOnlyPackagePath, "pi-only.mjs"),
  jsonResult({ status: "PASS", summary: "The pi-only check passed" }),
);
await writeVerificationPackage(
  "publisher-fail",
  [
    {
      id: "publisher-fail:check",
      label: "Fail check",
      description: "A failing check",
      entry: "./fail.mjs",
      pathTriggers: ["tests/**"],
    },
  ],
  {
    "fail.mjs": jsonResult(
      { status: "FAIL", summary: "The check failed", evidence: "fixture failed", nextCheck: "inspect fixture" },
      1,
    ),
  },
);
await writeVerificationPackage(
  "publisher-duplicate-one",
  [{ id: "publisher-duplicate:check", label: "Duplicate one", description: "Duplicate check", entry: "./one.mjs" }],
  { "one.mjs": jsonResult({ status: "PASS", summary: "should not run" }) },
);
await writeVerificationPackage(
  "publisher-duplicate-two",
  [{ id: "publisher-duplicate:check", label: "Duplicate two", description: "Duplicate check", entry: "./two.mjs" }],
  { "two.mjs": jsonResult({ status: "PASS", summary: "should not run" }) },
);
await writeVerificationPackage(
  "publisher-duplicate-three",
  [{ id: "publisher-duplicate:check", label: "Duplicate three", description: "Duplicate check", entry: "./three.mjs" }],
  { "three.mjs": jsonResult({ status: "PASS", summary: "should not run" }) },
);
await writeVerificationPackage(
  "publisher-invalid",
  [
    {
      id: "publisher-invalid:check",
      label: "Invalid check",
      description: "Invalid output",
      entry: "./invalid.mjs",
      executionScope: "changed-files",
    },
  ],
  { "invalid.mjs": 'process.stdout.write("STATUS");\n' },
);
await writeVerificationPackage(
  "publisher-timeout",
  [
    {
      id: "publisher-timeout:check",
      label: "Timeout check",
      description: "Timed out check",
      entry: "./timeout.mjs",
      executionScope: "changed-files",
      timeoutMs: 10,
    },
  ],
  { "timeout.mjs": 'setTimeout(() => process.stdout.write("{}"), 1000);\n' },
);
await writeVerificationPackage("publisher-traversal", [
  { id: "publisher-traversal:check", label: "Traversal check", description: "Unsafe entry", entry: "./../escape.mjs" },
]);
await writeVerificationPackage("publisher-invalid-scope", [
  {
    id: "publisher-invalid-scope:check",
    label: "Invalid execution scope",
    description: "An execution scope must be a string.",
    entry: "./check.mjs",
    executionScope: ["changed-files"],
  },
]);
await writeVerificationPackage("publisher-missing-entry", [
  {
    id: "publisher-missing-entry:check",
    label: "Missing entry",
    description: "Missing entry",
    entry: "./missing.mjs",
    executionScope: "changed-files",
  },
]);
await writeVerificationPackage(
  "publisher-nonzero",
  [
    {
      id: "publisher-nonzero:check",
      label: "Non-zero check",
      description: "Non-zero result",
      entry: "./nonzero.mjs",
      executionScope: "changed-files",
    },
  ],
  { "nonzero.mjs": "process.exitCode = 2;\n" },
);
const malformedPackagePath = join(verificationPackageDirectory, "publisher-malformed");
await mkdir(malformedPackagePath, { recursive: true });
await writeFile(
  join(malformedPackagePath, "package.json"),
  JSON.stringify({ name: "publisher-malformed", omp: { extensions: ["./index.js"], verifications: "not-an-array" } }),
);
const symlinkPackagePath = join(verificationPackageDirectory, "publisher-symlink");
const outsideCheckPath = join(verificationCwd, "outside-check.mjs");
await mkdir(symlinkPackagePath, { recursive: true });
await writeFile(
  join(symlinkPackagePath, "package.json"),
  JSON.stringify({
    name: "publisher-symlink",
    omp: {
      extensions: ["./index.js"],
      verifications: [
        {
          id: "publisher-symlink:check",
          label: "Symlink check",
          description: "Unsafe symlink entry",
          entry: "./link.mjs",
        },
      ],
    },
  }),
);
await writeFile(outsideCheckPath, jsonResult({ status: "PASS", summary: "should not run" }));
await symlink(outsideCheckPath, join(symlinkPackagePath, "link.mjs"));

await writeVerificationPackage(
  "publisher-registry",
  [
    {
      id: "publisher-registry:check",
      label: "Registry check",
      description: "Declared plugin check",
      entry: "./registry.mjs",
      executionScope: "changed-files",
      cost: "low",
    },
  ],
  { "registry.mjs": jsonResult({ status: "PASS", summary: "should run" }) },
  registryPackageDirectory,
);
await writeVerificationPackage(
  "publisher-ignored",
  [
    {
      id: "publisher-ignored:check",
      label: "Ignored check",
      description: "Transitive package check",
      entry: "./ignored.mjs",
    },
  ],
  { "ignored.mjs": jsonResult({ status: "PASS", summary: "must not be discovered" }) },
  registryPackageDirectory,
);
const registryDiscovered = await discoverVerificationChecks({ packageDirectory: registryPackageDirectory });
assert.deepEqual(
  registryDiscovered.checks.map((check) => check.id),
  ["publisher-registry:check"],
);

const discovered = await discoverVerificationChecks({ packageDirectory: verificationPackageDirectory });
assert.deepEqual(discovered.checks.map((check) => check.id).sort(), [
  "publisher-fail:check",
  "publisher-invalid:check",
  "publisher-missing-entry:check",
  "publisher-nonzero:check",
  "publisher-pass:check",
  "publisher-pi-only:check",
  "publisher-scoped:check",
  "publisher-timeout:check",
  "publisher-unrelated:check",
]);
assert.equal(discovered.blockedResults.filter((result) => result.id === "publisher-duplicate:check").length, 3);
assert.equal(discovered.blockedResults.find((result) => result.id === "publisher-traversal:check").status, "BLOCKED");
assert.equal(
  discovered.blockedResults.find((result) => result.id === "manifest:publisher-malformed").status,
  "BLOCKED",
);
assert.equal(discovered.blockedResults.find((result) => result.id === "publisher-symlink:check").status, "BLOCKED");
const invalidScope = discovered.blockedResults.find((result) => result.id === "publisher-invalid-scope:check");
assert.equal(invalidScope.status, "BLOCKED");
assert.match(invalidScope.evidence, /executionScope must be a non-empty string/);

const runSelectedRule = (rule) =>
  runInstalledVerificationChecks({
    cwd: verificationCwd,
    packageDirectory: verificationPackageDirectory,
    target: activeTestPath,
    rule,
  });
const verificationResults = await runSelectedRule("publisher-pass:check");
assert.deepEqual(
  verificationResults.map(({ id, status }) => [id, status]),
  [["publisher-pass:check", "PASS"]],
);

const [manualScoped] = await runSelectedRule("publisher-scoped:check");
assert.equal(manualScoped.evidence, JSON.stringify([activeTestPath]));

const [failure] = await runSelectedRule("publisher-fail:check");
assert.equal(failure.status, "FAIL");

const malformedResults = await runSelectedRule("publisher-invalid:check");
assert.deepEqual(
  malformedResults.map(({ id, status, evidence }) => ({
    id,
    status,
    evidence,
  })),
  [
    {
      id: "publisher-invalid:check",
      status: "BLOCKED",
      evidence: "STATUS",
    },
  ],
);

const automaticResults = await runAutomaticVerification({
  cwd: verificationCwd,
  repositoryRoot: verificationCwd,
  changedPaths: [activeTestPath],
  packageDirectory: verificationPackageDirectory,
});
const automaticPass = automaticResults.find(
  (result) => result.id === "publisher-pass:check" && result.status === "PASS",
);
assert.deepEqual(automaticPass.matches, [
  {
    path: activeTestPath,
    trigger: "tests/**",
  },
]);
assert.equal(
  automaticResults.some((result) => result.id === "publisher-unrelated:check"),
  false,
);
assert.equal(automaticResults.find((result) => result.id === "publisher-fail:check").status, "FAIL");
assert.equal(
  automaticResults.find((result) => result.id === "publisher-scoped:check").evidence,
  JSON.stringify([activeTestPath]),
);

await writeFile(
  join(verificationCwd, ".omp-verifier.json"),
  JSON.stringify({
    suppressions: [
      {
        id: "publisher-pass:check",
        path: "tests/suppressed/**",
        reason: "Legacy fixture is intentionally exempt.",
      },
    ],
  }),
);
const suppressedResults = await runAutomaticVerification({
  cwd: verificationCwd,
  repositoryRoot: verificationCwd,
  changedPaths: ["tests/suppressed/example.test.js"],
  packageDirectory: verificationPackageDirectory,
});
assert.equal(suppressedResults.find((result) => result.id === "publisher-pass:check").status, "SUPPRESSED");
assert.match(
  suppressedResults.find((result) => result.id === "publisher-pass:check").evidence,
  /Legacy fixture is intentionally exempt/,
);

await writeFile(join(verificationCwd, ".omp-verifier.json"), '{"suppressions": "invalid"}');
const invalidSuppressionResults = await runAutomaticVerification({
  cwd: verificationCwd,
  repositoryRoot: verificationCwd,
  changedPaths: [activeTestPath],
  packageDirectory: verificationPackageDirectory,
});

await writeFile(
  join(verificationCwd, ".omp-verifier.json"),
  JSON.stringify({
    suppressions: [
      {
        id: "publisher-missing:check",
        path: "tests/**",
        reason: "The installed check was removed.",
      },
    ],
  }),
);
const unknownSuppressionResults = await runAutomaticVerification({
  cwd: verificationCwd,
  repositoryRoot: verificationCwd,
  changedPaths: [activeTestPath],
  packageDirectory: verificationPackageDirectory,
});
assert.equal(unknownSuppressionResults.find((result) => result.id === "publisher-missing:check").status, "BLOCKED");
assert.equal(
  invalidSuppressionResults.find((result) => result.id === "suppression:.omp-verifier.json").status,
  "BLOCKED",
);
await verifier.handler("checks", { ...ctx, cwd: verificationCwd, verificationPackageDirectory });
const checksMessage = registrations.notices.at(-1).message;
assert.match(checksMessage, /^Installed verification checks: 9\nDiscovery blockers: /);
assert.match(checksMessage, /publisher-pass:check — Pass check/);
assert.match(checksMessage, /BLOCKED publisher-duplicate:check/);
assert.match(checksMessage, /Run checks: \/verifier run/);

const scopedCheckout = join(registryRoot, "scoped-checkout");
const committedFile = "tests/committed.js";
const draftFile = "tests/file with spaces.js";
const otherDraftFile = "tests/other draft.js";
await mkdir(join(scopedCheckout, "tests"), { recursive: true });
await writeFile(join(scopedCheckout, committedFile), "export const committed = 1;\n");
const git = (...args) => execFileSync("git", args, { cwd: scopedCheckout, encoding: "utf8" }).trim();
git("init", "--quiet");
git("add", "--", committedFile);
git(
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
  "commit",
  "-qm",
  "Fixture commit",
);
await writeFile(join(scopedCheckout, draftFile), "export const draft = 2;\n");
await writeFile(join(scopedCheckout, otherDraftFile), "export const otherDraft = 3;\n");
git("add", "--", draftFile, otherDraftFile);
const scopedCtx = { ...ctx, cwd: scopedCheckout, verificationPackageDirectory };

await verifier.handler("run --rule=publisher-scoped:check", scopedCtx);
assert.match(
  registrations.notices.at(-1).message,
  /Scoped paths: \["tests\/file with spaces\.js","tests\/other draft\.js"\]/,
);

await verifier.handler('run "tests/file with spaces.js" --rule publisher-scoped:check', scopedCtx);
assert.match(registrations.notices.at(-1).message, /Scoped paths: \["tests\/file with spaces\.js"\]/);

await verifier.handler("run latest --rule=publisher-scoped:check", scopedCtx);
assert.match(registrations.notices.at(-1).message, /Scoped paths: \["tests\/committed\.js"\]/);

await verifier.handler('run "tests/file with spaces.js', scopedCtx);
assert.deepEqual(registrations.notices.at(-1), {
  message: "Unclosed quote in /verifier run arguments. Quote the full file path and retry.",
  level: "error",
});

await verifier.handler("run --worktree", scopedCtx);
assert.match(registrations.notices.at(-1).message, /unknown option '--worktree'/);

await verifier.handler("run --help", scopedCtx);
assert.match(registrations.notices.at(-1).message, /^Usage: \/verifier run \[latest\|hash\|file\|directory\|--repo\]/);

await test("when a repository rule runs in OMP, replaces the live widget with the final aggregate report", async () => {
  // Arrange
  const widgets = [];

  // Act
  await verifier.handler("run --repo --rule=publisher-scoped:check", {
    ...scopedCtx,
    hasUI: true,
    mode: "tui",
    ui: {
      ...ctx.ui,
      setWidget: (key, lines) => widgets.push({ key, lines }),
    },
  });

  // Assert
  assert.match(widgets[0].lines[0], /Repository · 3 tracked files/);
  assert.match(widgets[0].lines[1], /Planned checks: 1 · Semantic reviews: 0/);
  assert.ok(widgets.some(({ lines }) => lines?.some((line) => line.includes("❯ 1. Scoped check"))));
  assert.deepEqual(widgets.at(-1), { key: "verifier-run-progress", lines: undefined });
  assert.match(registrations.messages.at(-1).message.content, /Scoped check \(publisher-scoped:check\) · 1 passed/);
});

await test("when widget traffic exceeds 16 MiB, the final repository report still arrives", async (t) => {
  // Arrange
  const agentDir = await mkdtemp(join(tmpdir(), "verifier-widget-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  await mkdir(join(agentDir, "verifier"));
  await writeFile(
    join(agentDir, "verifier", "omp-verifier.mjs"),
    `
    import { once } from "node:events";
    const line = "omp-verifier-progress " + JSON.stringify({lines: ["x".repeat(4096)], advanced: true}) + "\\n";
    for (let i = 0; i < 4096; i++) {
      if (!process.stderr.write(line)) await once(process.stderr, "drain");
    }
    console.log(JSON.stringify({ text: "Repository complete", styles: [] }));
  `,
  );
  let received = 0;

  // Act
  await verifier.handler("run --repo", {
    ...ctx,
    agentDir,
    cwd: scopedCheckout,
    hasUI: true,
    mode: "tui",
    ui: {
      ...ctx.ui,
      setWidget: (_, lines) => {
        if (lines) received += lines[0].length;
      },
    },
  });

  // Assert
  assert.equal(received, 16 * 1024 * 1024);
  assert.equal(registrations.messages.at(-1).message.content, "Repository complete");
});

await test(
  "when sessions switch before the child exits, cleanup preserves the new session's progress",
  { timeout: 15000 },
  async (t) => {
    // Arrange
    const agentDir = await mkdtemp(join(tmpdir(), "verifier-switch-"));
    t.after(() => rm(agentDir, { recursive: true, force: true }));
    await mkdir(join(agentDir, "verifier"));
    await writeFile(
      join(agentDir, "verifier", "omp-verifier.mjs"),
      `
    setInterval(() => {}, 1000);
    console.error("omp-verifier-progress " + JSON.stringify({lines: [String(process.pid)], advanced: true}));
  `,
    );
    const widgets = [];
    const notices = registrations.notices.length;

    // Act
    await verifier.handler("run --repo", {
      ...ctx,
      agentDir,
      cwd: scopedCheckout,
      hasUI: true,
      mode: "tui",
      ui: {
        ...ctx.ui,
        setWidget: (_, lines) => {
          widgets.push(lines);
          if (lines) {
            registrations.events.get("session_switch")();
            widgets.push(["New session progress"]);
          }
        },
      },
    });

    // Assert
    assert.throws(() => process.kill(Number(widgets[0][0]), 0), { code: "ESRCH" });
    assert.deepEqual(widgets.slice(1), [undefined, ["New session progress"]]);
    assert.equal(registrations.notices.length, notices);
  },
);

await test(
  "when overlapping runs finish out of order, the active run keeps its progress",
  { skip: process.platform === "win32" },
  async (t) => {
    // Arrange
    const agentDir = await mkdtemp(join(tmpdir(), "verifier-overlap-"));
    t.after(() => rm(agentDir, { recursive: true, force: true }));
    await mkdir(join(agentDir, "verifier"));
    await writeFile(
      join(agentDir, "verifier", "omp-verifier.mjs"),
      `
      const timer = setTimeout(() => process.exit(1), 10000);
      process.once("SIGUSR2", () => clearTimeout(timer));
      console.error("omp-verifier-progress " + JSON.stringify({ lines: [String(process.pid)], advanced: true }));
    `,
    );
    const widgets = [];
    async function start() {
      const ready = Promise.withResolvers();
      const done = verifier.handler("run --repo", {
        ...ctx,
        agentDir,
        cwd: scopedCheckout,
        hasUI: true,
        mode: "tui",
        ui: {
          ...ctx.ui,
          setWidget(_, lines) {
            widgets.push(lines);
            if (lines) ready.resolve(lines);
          },
        },
      });
      const lines = await Promise.race([ready.promise, done]);
      if (!lines) throw new Error("No progress received");
      return {
        lines,
        finish() {
          process.kill(Number(lines[0]), "SIGUSR2");
          return done;
        },
      };
    }

    // Act
    const first = await start();
    const second = await start();
    await first.finish();
    const visible = widgets.at(-1);
    await second.finish();

    // Assert
    assert.deepEqual(visible, second.lines);
    assert.equal(widgets.at(-1), undefined);
  },
);

await test("when no interactive session can host a background run, the command offers foreground execution", async () => {
  // Arrange
  const rpc = { ...ctx, mode: "rpc", hasUI: true };
  const before = registrations.messages.length;

  // Act
  await verifier.handler("run --background --repo", rpc);

  // Assert
  assert.match(registrations.notices.at(-1).message, /interactive OMP session.*foreground/);
  assert.equal(registrations.messages.length, before);
});

await test("when a legacy coordinator returns one report, displays it outside model context", async (t) => {
  // Arrange
  const agentDir = await mkdtemp(join(tmpdir(), "verifier-legacy-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  await mkdir(join(agentDir, "verifier"));
  await writeFile(
    join(agentDir, "verifier", "omp-verifier.mjs"),
    `console.log(JSON.stringify({ text: "FAIL fixture:legacy", styles: [] }));`,
  );
  const before = registrations.messages.length;
  const notice = Promise.withResolvers();
  const ui = { setWidget() {}, notify: notice.resolve };

  // Act
  await verifier.handler("run --background", { agentDir, ui, hasUI: true, mode: "tui" });
  const text = await notice.promise;

  // Assert
  assert.equal(text, "FAIL fixture:legacy");
  assert.equal(registrations.messages.length, before);
});

const backgroundRun = "run --background --repo";
const backgroundTestOptions = { timeout: 5000 };

async function setupControlledRun(t) {
  const agentDir = await mkdtemp(join(tmpdir(), "verifier-background-"));
  const server = createServer();
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
    registrations.events.get("session_switch")();
    await rm(agentDir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  await mkdir(join(agentDir, "verifier"));
  await writeFile(
    join(agentDir, "verifier", "omp-verifier.mjs"),
    `
    import { createConnection } from "node:net";
    const socket = createConnection(${server.address().port}, "127.0.0.1");
    const progress = (line) => {
      console.error("omp-verifier-progress " + JSON.stringify({ lines: [line, String(process.pid)] }));
    };
    const report = () => {
      const background = process.env.OMP_VERIFIER_BACKGROUND === "1";
      const text = background ? "Background repository complete" : "Foreground repository complete";
      const payload = { text, styles: [] };
      const expanded = { text: "PASS fixture:controlled", styles: [] };
      console.log(JSON.stringify(background ? { preview: payload, expanded } : payload));
    };
    process.once("SIGTERM", () => {
      progress("Late progress from terminated verification");
      socket.off("end", report);
      report();
      socket.end();
    });
    socket.once("connect", () => progress("Controlled repository running"));
    socket.once("end", report);
  `,
  );

  const messagesStart = registrations.messages.length;
  const noticesStart = registrations.notices.length;
  const widgets = [];
  const ready = Promise.withResolvers();
  const cleared = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const runCtx = {
    ...ctx,
    agentDir,
    cwd: scopedCheckout,
    hasUI: true,
    mode: "tui",
    ui: {
      notify(message, level) {
        ctx.ui.notify(message, level);
        if (/cancelled/i.test(message)) {
          cancelled.resolve(message);
        }
      },
      setWidget(key, lines) {
        widgets.push({ key, lines });
        if (lines?.includes("Controlled repository running")) {
          ready.resolve(Number(lines[1]));
        }
        if (!lines) {
          cleared.resolve();
        }
      },
    },
  };

  return {
    runCtx,
    widgets,
    ready: ready.promise,
    cleared: cleared.promise,
    cancelled: cancelled.promise,
    nextChild: async () => (await once(server, "connection"))[0],
    messages: () => registrations.messages.slice(messagesStart),
    notices: () => registrations.notices.slice(noticesStart),
  };
}

await test(
  "when a background run is repeated before completion, refuses overlap and publishes one report",
  backgroundTestOptions,
  async (t) => {
    // Arrange
    const run = await setupControlledRun(t);
    const childProcessSpawnSpy = t.mock.method(ChildProcess.prototype, "spawn");
    const child = run.nextChild();

    // Act
    await verifier.handler(backgroundRun, run.runCtx);
    const socket = await child;
    await run.ready;
    await verifier.handler(backgroundRun, run.runCtx);
    const pending = run.messages();
    socket.end();
    await run.cleared;
    const reports = run.messages();

    // Assert
    assert.match(run.widgets[0].lines.join("\n"), /running checks.*\/verifier cancel/i);
    assert.match(run.notices().at(-1).message, /already in progress/i);
    assert.deepEqual(pending, []);
    const coordinator = join(run.runCtx.agentDir, "verifier", "omp-verifier.mjs");
    const launchedCommands = childProcessSpawnSpy.mock.calls.map((call) => call.arguments[0].args);
    assert.equal(launchedCommands.filter((args) => args.includes(coordinator)).length, 1);
    assert.equal(reports.length, 1);
    // Without the optional TUI the single transcript message carries the full verdict.
    assert.equal(reports[0].message.content, "PASS fixture:controlled");
    assert.equal(reports[0].message.excludeFromContext, true);
    assert.equal(reports[0].message.display, true);
    assert.equal(reports[0].options.deliverAs, undefined);
    assert.equal(reports[0].options.triggerTurn, false);
    assert.deepEqual(run.widgets.at(-1), { key: "verifier-run-progress", lines: undefined });
  },
);

await test(
  "when a background run is cancelled, discards its late result and waits for shutdown",
  backgroundTestOptions,
  async (t) => {
    // Arrange
    const run = await setupControlledRun(t);
    const child = run.nextChild();
    await verifier.handler(backgroundRun, run.runCtx);
    const socket = await child;
    const pid = await run.ready;
    const childClosed = once(socket, "close");

    // Act
    await verifier.handler("cancel", run.runCtx);
    await run.cancelled;

    // Assert
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    await childClosed;
    assert.deepEqual(run.messages(), []);
    assert.ok(run.widgets.every(({ lines }) => !lines?.includes("Late progress from terminated verification")));
    assert.deepEqual(run.widgets.at(-1), { key: "verifier-run-progress", lines: undefined });
  },
);

await test(
  "when switching sessions, discards old background output and leaves foreground runs usable",
  backgroundTestOptions,
  async (t) => {
    // Arrange
    const run = await setupControlledRun(t);
    const childProcessSpawnSpy = t.mock.method(ChildProcess.prototype, "spawn");
    await verifier.handler(backgroundRun, run.runCtx);
    const pid = await run.ready;
    const coordinator = childProcessSpawnSpy.mock.calls.find((call) => call.this.pid === pid).this;
    const oldChildClosed = once(coordinator, "close");
    const noticesBeforeSwitch = run.notices();

    // Act
    registrations.events.get("session_switch")();
    const lastOldWidget = run.widgets.at(-1);
    const widgetsAtSwitch = run.widgets.length;
    const nextChild = run.nextChild();
    let foregroundFinished = false;
    const foreground = verifier.handler("run --repo", run.runCtx).then(() => {
      foregroundFinished = true;
    });
    const nextSocket = await nextChild;
    await oldChildClosed;
    // Let the transport's close handler and background completion handlers settle.
    await new Promise((resolve) => setImmediate(resolve));
    const returnedEarly = foregroundFinished;
    const pending = run.messages();
    nextSocket.end();
    await foreground;

    // Assert
    assert.deepEqual(lastOldWidget, { key: "verifier-run-progress", lines: undefined });
    assert.equal(returnedEarly, false);
    assert.deepEqual(pending, []);
    assert.deepEqual(run.notices(), noticesBeforeSwitch);
    assert.equal(run.messages().length, 1);
    assert.equal(run.messages()[0].message.content, "Foreground repository complete");
    assert.ok(run.widgets.slice(widgetsAtSwitch).some(({ lines }) => lines?.includes("Controlled repository running")));
    assert.ok(run.widgets.every(({ lines }) => !lines?.includes("Late progress from terminated verification")));
    assert.deepEqual(run.widgets.at(-1), { key: "verifier-run-progress", lines: undefined });
  },
);

await test("when slash run receives a positional check ID, it asks for --rule", async () => {
  // Arrange
  const input = "run publisher-scoped:check";

  // Act
  await verifier.handler(input, scopedCtx);

  // Assert
  const notice = registrations.notices.at(-1);
  assert.equal(notice.level, "error");
  assert.match(notice.message, /use --rule=.*instead of a positional check ID/i);
});

await test("when slash verify is used as a top-level command, it reports supported commands", async () => {
  // Arrange
  const input = "verify publisher-scoped:check";

  // Act
  await verifier.handler(input, scopedCtx);

  // Assert
  const notice = registrations.notices.at(-1);
  assert.equal(notice.level, "error");
  assert.match(notice.message, /^Usage: \/verifier /);
  assert.match(notice.message, /\brun\b/);
});

await verifier.handler(`run "${draftFile}" --tier quality`, scopedCtx);
const verificationMessage = registrations.notices.at(-1).message;
assert.match(verificationMessage, /✓ PASS [^\n]*\(publisher-pass:check\)/);
assert.match(verificationMessage, /✓ PASS [^\n]*\(publisher-pi-only:check\)/);
assert.match(verificationMessage, /Checks +1 failed \| 11 blocked \| 3 passed \(15\)/);
assert.match(verificationMessage, /FAIL publisher-fail:check/);
assert.match(verificationMessage, /BLOCKED publisher-missing-entry:check/);
assert.match(verificationMessage, /BLOCKED publisher-nonzero:check/);
assert.match(verificationMessage, /BLOCKED publisher-invalid:check/);
assert.match(verificationMessage, /BLOCKED publisher-symlink:check/);
assert.match(verificationMessage, /BLOCKED publisher-timeout:check/);
assert.match(verificationMessage, /BLOCKED publisher-duplicate:check/);

const emptyVerificationPackageDirectory = await mkdtemp(join(tmpdir(), "omp-verifier-empty-packages-"));
await verifier.handler("checks", {
  ...ctx,
  cwd: verificationCwd,
  verificationPackageDirectory: emptyVerificationPackageDirectory,
});
assert.match(registrations.notices.at(-1).message, /^No usable verification checks found\.\nNext: Install/);

registrations.notices.length = 0;
const agentDir = await mkdtemp(join(tmpdir(), "omp-verifier-agent-"));
const repo = await mkdtemp(join(tmpdir(), "omp-verifier-repo-"));
await verifierPlugin({ ...pi, pi: { getAgentDir: () => agentDir } });
await verifier.handler("status --details", { ...ctx, cwd: repo, agentDir });
const { content: statusMessage, details: statusDetails } = registrations.messages.at(-1).message;
assert.match(statusMessage, /^Verifier status details\n/);
assert.match(statusMessage, /Generation ID: [\da-f-]{36}\nGeneration digest: [\da-f]{64}/);
assert.equal(statusMessage, [statusDetails.title, ...statusDetails.lines].join("\n"));

await verifier.handler("timings", { ...ctx, cwd: repo, agentDir });
assert.match(
  registrations.notices.at(-1).message,
  /^No recorded verification runs in this working directory\.\nRun checks: \/verifier run/,
);

await verifier.handler("generation", { ...ctx, cwd: repo, agentDir });
assert.match(
  registrations.notices.at(-1).message,
  /^Active verifier generation selected for new runs:\nCoordinator version: /,
);

const manualAgentDir = join(registryRoot, "agent");
const manualRoster = join(manualAgentDir, "WATCHDOG.yml");
const independentAdvisor = "advisors:\n  - name: learner\n";
await mkdir(manualAgentDir, { mode: 0o700 });
await writeFile(manualRoster, independentAdvisor);
const manualCtx = {
  ...ctx,
  cwd: repo,
  agentDir: manualAgentDir,
};
await verifier.handler("mode manual", manualCtx);
assert.match(registrations.notices.at(-1).message, /^Verifier mode: manual\nVerifier tier: balanced\b/);
assert.equal(await readFile(manualRoster, "utf8"), independentAdvisor);

const advisorRegistrations = [];
let manualVerifier;
await verifierPlugin({
  ...pi,
  pi: { getAgentDir: () => manualAgentDir },
  on(event) {
    advisorRegistrations.push(event);
  },
  registerCommand(name, command) {
    if (name === "verifier") manualVerifier = command;
  },
  registerTool(tool) {
    advisorRegistrations.push(tool.name);
  },
  registerTranscriptPresenter() {
    advisorRegistrations.push("advisor presenter");
  },
});
assert.ok(!advisorRegistrations.some((event) => event.startsWith("advisor")));
assert.equal(await readFile(manualRoster, "utf8"), independentAdvisor);

assert.deepEqual(
  manualVerifier.getArgumentCompletions("mode m").map((item) => item.value),
  ["mode manual"],
);
assert.equal(manualVerifier.getArgumentCompletions("mode manual "), null);
assert.deepEqual(manualVerifier.getArgumentCompletions("wa"), []);

await manualVerifier.handler("status", manualCtx);
const manualStatus = registrations.messages.at(-1);
assert.equal(manualStatus.options.triggerTurn, false);
assert.match(manualStatus.message.content, /Mode: Manual\nTier: Balanced\nAfter edits: Off/);
assert.doesNotMatch(manualStatus.message.content, /incomplete|Advisor activity|Advisor guidance/);

await manualVerifier.handler(`run ${committedFile} --rule publisher-registry:check --tier budget`, {
  ...manualCtx,
  cwd: scopedCheckout,
});
assert.match(registrations.notices.at(-1).message, /✓ PASS [^\n]*\(publisher-registry:check\)/);

await Promise.all([
  rm(verificationPackageDirectory, { recursive: true, force: true }),
  rm(emptyVerificationPackageDirectory, { recursive: true, force: true }),
  rm(verificationCwd, { recursive: true, force: true }),
  rm(registryRoot, { recursive: true, force: true }),
  rm(agentDir, { recursive: true, force: true }),
  rm(repo, { recursive: true, force: true }),
  rm(startupAgentDir, { recursive: true, force: true }),
]);

console.log("Verifier plugin command smoke test passed");
