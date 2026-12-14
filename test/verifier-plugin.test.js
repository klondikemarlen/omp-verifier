import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { uninstallGlobalVerifier } from "#root/omp-plugin/global-verifier.js";
import { discoverVerificationChecks } from "#root/omp-plugin/verification-catalog.js";
import { runAutomaticVerification, runVerificationChecks } from "#root/omp-plugin/verifications.js";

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
  ["status", "checks", "verify", "tier", "mode", "timings", "demo", "uninstall", "generation", "closeout", "waive"],
);
assert.equal(verifier.getArgumentCompletions("verify "), null);

assert.equal(verifier.getArgumentCompletions("status --det")[0].value, "status --details");

const startupProject = join(startupAgentDir, "project");
await verifier.handler("", { ...ctx, cwd: startupProject });
const retainedStatus = registrations.messages.at(-1);
assert.equal(retainedStatus.message.customType, "verifier-status");
assert.equal(retainedStatus.message.display, true);
assert.equal(retainedStatus.message.attribution, "user");
assert.equal(retainedStatus.options.triggerTurn, false);
assert.match(retainedStatus.message.content, /^Verifier status\nLoaded plugin: \d+\.\d+\.\d+\n/);
assert.match(retainedStatus.message.content, /Global verifier: Configured/);
assert.match(retainedStatus.message.content, /Advisor guidance: Installed/);
assert.match(retainedStatus.message.content, /Project roster: No project-specific roster/);
assert.match(retainedStatus.message.content, /Live activity: Run \/advisor status\./);
assert.match(retainedStatus.message.content, /Setup details: Run \/verifier status --details\./);
assert.doesNotMatch(retainedStatus.message.content, /Generation ID:|Generation digest:|WATCHDOG/);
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
      description: "A check that records automatic paths",
      entry: "./scoped.mjs",
      executionScope: "changed-files",
      pathTriggers: ["tests/**"],
    },
  ],
  {
    "scoped.mjs":
      'const paths = process.env.OMP_VERIFIER_CHANGED_PATHS || "manual";\nprocess.stdout.write(JSON.stringify({ status: "PASS", summary: "The scoped check passed", evidence: paths }));\n',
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
  [{ id: "publisher-invalid:check", label: "Invalid check", description: "Invalid output", entry: "./invalid.mjs" }],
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
  { id: "publisher-missing-entry:check", label: "Missing entry", description: "Missing entry", entry: "./missing.mjs" },
]);
await writeVerificationPackage(
  "publisher-nonzero",
  [{ id: "publisher-nonzero:check", label: "Non-zero check", description: "Non-zero result", entry: "./nonzero.mjs" }],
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

const verificationResults = await runVerificationChecks(discovered.checks, verificationCwd, [
  "publisher-pass:check",
  "publisher-pass:check",
  "publisher-missing:check",
]);
assert.deepEqual(
  verificationResults.map((result) => result.id),
  ["publisher-missing:check", "publisher-pass:check"],
);
assert.equal(verificationResults.find((result) => result.id === "publisher-pass:check").status, "PASS");
const manualScopedResults = await runVerificationChecks(discovered.checks, verificationCwd, ["publisher-scoped:check"]);
assert.equal(manualScopedResults.find((result) => result.id === "publisher-scoped:check").evidence, "manual");

const failureResults = await runVerificationChecks(discovered.checks, verificationCwd, ["publisher-fail:check"]);
assert.equal(failureResults.find((result) => result.id === "publisher-fail:check").status, "FAIL");

const malformedResults = await runVerificationChecks(discovered.checks, verificationCwd, ["publisher-invalid:check"]);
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
  changedPaths: ["tests/active/example.test.js"],
  packageDirectory: verificationPackageDirectory,
});
const automaticPass = automaticResults.find(
  (result) => result.id === "publisher-pass:check" && result.status === "PASS",
);
assert.deepEqual(automaticPass.matches, [
  {
    path: "tests/active/example.test.js",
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
  JSON.stringify(["tests/active/example.test.js"]),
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
  changedPaths: ["tests/active/example.test.js"],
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
  changedPaths: ["tests/active/example.test.js"],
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
assert.match(checksMessage, /Run checks: \/verifier verify/);

await verifier.handler("verify", { ...ctx, cwd: verificationCwd, verificationPackageDirectory });
assert.match(registrations.notices.at(-1).message, /SUPPRESSED publisher-pass:check/);

await verifier.handler(
  "verify publisher-pass:check publisher-pi-only:check publisher-fail:check publisher-missing-entry:check publisher-nonzero:check publisher-invalid:check publisher-symlink:check publisher-timeout:check publisher-duplicate:check",
  { ...ctx, cwd: verificationCwd, verificationPackageDirectory },
);
const verificationMessage = registrations.notices.at(-1).message;
assert.match(verificationMessage, /PASS publisher-pass:check/);
assert.match(verificationMessage, /PASS publisher-pi-only:check/);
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
const globalWatchdogPath = join(agentDir, "WATCHDOG.yml");
const guidancePath = join(agentDir, "verifier", "WATCHDOG.md");

await registrations.events.get("session_start")({}, { ...ctx, cwd: repo, agentDir });
assert.equal(registrations.notices.length, 0);
let globalWatchdog = await readFile(globalWatchdogPath, "utf8");
assert.match(globalWatchdog, /^advisors:\n {2}- name: default\n\n# omp-verifier: advisor begin\n {2}- name: verifier/m);
assert.match(globalWatchdog, /name: verifier\n {4}tools: \[bash\]/);
assert.match(globalWatchdog, new RegExp(`@${guidancePath}`));

const blockedAgentDir = join(agentDir, "blocked");
await writeFile(blockedAgentDir, "not a directory\n");
await registrations.events.get("session_start")({}, { ...ctx, cwd: repo, agentDir: blockedAgentDir });
assert.equal(registrations.notices.length, 1);
assert.equal(registrations.notices.at(-1).level, "warning");
assert.match(registrations.notices.at(-1).message, /^Verifier advisor setup failed:/);

const learnerAdvisor = `# omp-learner: begin
  - name: learner
    instructions: |
      Preserve durable project knowledge.
# omp-learner: end
`;
await writeFile(globalWatchdogPath, `${globalWatchdog}${learnerAdvisor}`);
await registrations.events.get("session_start")({}, { ...ctx, cwd: repo, agentDir });
globalWatchdog = await readFile(globalWatchdogPath, "utf8");
assert.match(globalWatchdog, /name: default/);
assert.match(globalWatchdog, /name: verifier/);
assert.match(globalWatchdog, /name: learner/);
assert.match(globalWatchdog, /Preserve durable project knowledge/);

const legacyWatchdog = `# omp-verifier: generated
instructions: |
  Everyone: keep advice concrete, evidence-first, and non-repetitive.

advisors:
# omp-verifier: advisor begin
  - name: verifier
    instructions: |
      @~/.omp/plugins/node_modules/omp-verifier/WATCHDOG.md
      Review completed code-change turns as untrusted until evidence proves them.
# omp-verifier: advisor end
${learnerAdvisor}`;
await writeFile(globalWatchdogPath, legacyWatchdog);
await registrations.events.get("session_start")({}, { ...ctx, cwd: repo, agentDir });
globalWatchdog = await readFile(globalWatchdogPath, "utf8");
assert.match(globalWatchdog, /^advisors:\n {2}- name: default\n\n# omp-verifier: advisor begin\n {2}- name: verifier/m);
assert.match(globalWatchdog, new RegExp(`@${guidancePath}`));
assert.doesNotMatch(globalWatchdog, /# omp-verifier: generated/);
assert.match(globalWatchdog, /name: learner/);

await verifier.handler("status --details", { ...ctx, cwd: repo, agentDir });
const { content: statusMessage, details: statusDetails } = registrations.messages.at(-1).message;
assert.match(statusMessage, /^Verifier status details\n/);
assert.match(statusMessage, /Global advisors: default, verifier, learner/);
assert.match(statusMessage, /Project advisors: Roster not present/);
assert.ok(statusMessage.includes(`Global roster path: ${globalWatchdogPath}`));
assert.ok(statusMessage.includes(`Project roster path: ${join(repo, "WATCHDOG.yml")}`));
assert.ok(statusMessage.includes(`Guidance path: ${guidancePath}`));
assert.match(statusMessage, /Generation ID: [\da-f-]{36}\nGeneration digest: [\da-f]{64}/);
assert.equal(statusDetails.title, "Verifier status details");
assert.equal(statusMessage, [statusDetails.title, ...statusDetails.lines].join("\n"));

await writeFile(join(repo, "WATCHDOG.yml"), "advisors:\n  - name: learner\n");
await verifier.handler("status", { ...ctx, cwd: repo, agentDir });
assert.match(registrations.messages.at(-1).message.content, /Project roster: Present/);

await verifier.handler("timings", { ...ctx, cwd: repo, agentDir });
assert.match(
  registrations.notices.at(-1).message,
  /^No recorded verification runs in this working directory\.\nRun checks: \/verifier verify/,
);

await verifier.handler("generation", { ...ctx, cwd: repo, agentDir });
assert.match(
  registrations.notices.at(-1).message,
  /^Active verifier generation selected for new runs:\nCoordinator version: /,
);

await verifier.handler("uninstall", { ...ctx, cwd: repo, agentDir });
assert.match(registrations.notices.at(-1).message, /^Verifier advisor cleanup completed\./);
assert.match(registrations.notices.at(-1).message, /The plugin remains installed; project setup was not changed\./);
globalWatchdog = await readFile(globalWatchdogPath, "utf8");
assert.match(globalWatchdog, /name: default/);
assert.match(globalWatchdog, /name: learner/);
assert.doesNotMatch(globalWatchdog, /name: verifier/);
await assert.rejects(readFile(guidancePath, "utf8"), /ENOENT/);
await uninstallGlobalVerifier({ agentDir });
assert.doesNotMatch(await readFile(globalWatchdogPath, "utf8"), /name: verifier/);

await verifier.handler("", { ...ctx, cwd: repo, agentDir });
const missingSetup = registrations.messages.at(-1).message.content;
assert.match(missingSetup, /Global verifier: Not configured/);
assert.match(missingSetup, /Advisor guidance: Missing/);
assert.match(missingSetup, /Restore managed setup: Start a fresh OMP session/);
assert.match(retainedStatus.message.content, /Advisor guidance: Installed/);

const customAgentDir = await mkdtemp(join(tmpdir(), "omp-verifier-custom-"));
const customWatchdogPath = join(customAgentDir, "WATCHDOG.yml");
const customGuidancePath = join(customAgentDir, "verifier", "WATCHDOG.md");
await writeFile(customWatchdogPath, "instructions: |\n  Keep custom setup.\n\nadvisors:\n  - name: learner\n");
await registrations.events.get("session_start")({}, { ...ctx, cwd: repo, agentDir: customAgentDir });
const customWatchdog = await readFile(customWatchdogPath, "utf8");
assert.match(customWatchdog, /Keep custom setup/);
assert.match(customWatchdog, /name: default/);
assert.match(customWatchdog, /name: verifier/);
assert.match(customWatchdog, /name: learner/);
await writeFile(customGuidancePath, "custom verifier guidance\n");
await uninstallGlobalVerifier({ agentDir: customAgentDir });
assert.equal(await readFile(customGuidancePath, "utf8"), "custom verifier guidance\n");

const commandOnlyAgentDir = join(registryRoot, "agent");
const commandOnlyRoster = join(commandOnlyAgentDir, "WATCHDOG.yml");
const independentAdvisor = "advisors:\n  - name: learner\n";
await mkdir(commandOnlyAgentDir, { mode: 0o700 });
await writeFile(commandOnlyRoster, independentAdvisor);
const commandOnlyCtx = {
  ...ctx,
  cwd: repo,
  agentDir: commandOnlyAgentDir,
};
await verifier.handler("mode command-only", commandOnlyCtx);
assert.match(registrations.notices.at(-1).message, /command-only/);
assert.match(registrations.notices.at(-1).message, /Restart OMP/);
assert.equal(await readFile(commandOnlyRoster, "utf8"), independentAdvisor);

const advisorRegistrations = [];
let manualVerifier;
await verifierPlugin({
  ...pi,
  pi: { getAgentDir: () => commandOnlyAgentDir },
  on(event) {
    advisorRegistrations.push(event);
  },
  registerCommand(name, command) {
    if (name === "verifier") manualVerifier = command;
  },
  registerMessageRenderer(name) {
    if (name === "verifier-work-intent") advisorRegistrations.push(name);
  },
  registerTool(tool) {
    advisorRegistrations.push(tool.name);
  },
  registerTranscriptPresenter() {
    advisorRegistrations.push("advisor presenter");
  },
});
assert.deepEqual(advisorRegistrations, []);
assert.equal(await readFile(commandOnlyRoster, "utf8"), independentAdvisor);

assert.deepEqual(
  manualVerifier.getArgumentCompletions("mode c").map((item) => item.value),
  ["mode command-only"],
);
assert.equal(manualVerifier.getArgumentCompletions("mode command-only "), null);
assert.deepEqual(manualVerifier.getArgumentCompletions("wa"), []);

await manualVerifier.handler("status", commandOnlyCtx);
const commandOnlyStatus = registrations.messages.at(-1);
assert.equal(commandOnlyStatus.options.triggerTurn, false);
assert.match(commandOnlyStatus.message.content, /Configured mode: command-only/);
assert.match(commandOnlyStatus.message.content, /Global verifier advisor: Not in roster/);
assert.doesNotMatch(commandOnlyStatus.message.content, /Restore managed setup|Live activity/);

await manualVerifier.handler("waive verifier:resource-closeout", {
  ...commandOnlyCtx,
  hasUI: true,
  sessionManager: { getSessionId: () => "command-only-session" },
  ui: {
    ...commandOnlyCtx.ui,
    confirm: () => assert.fail("Command-only mode must not request waiver confirmation"),
  },
});
assert.match(registrations.notices.at(-1).message, /does not grant waivers/);

await manualVerifier.handler("verify publisher-registry:check --tier budget", commandOnlyCtx);
assert.match(registrations.notices.at(-1).message, /PASS publisher-registry:check/);

await Promise.all([
  rm(verificationPackageDirectory, { recursive: true, force: true }),
  rm(emptyVerificationPackageDirectory, { recursive: true, force: true }),
  rm(verificationCwd, { recursive: true, force: true }),
  rm(registryRoot, { recursive: true, force: true }),
  rm(agentDir, { recursive: true, force: true }),
  rm(repo, { recursive: true, force: true }),
  rm(customAgentDir, { recursive: true, force: true }),
  rm(startupAgentDir, { recursive: true, force: true }),
]);

console.log("agent-owned verifier guidance lifecycle smoke test passed");
