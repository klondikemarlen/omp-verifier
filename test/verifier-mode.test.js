import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { collectGlobalVerifierStatus, installGlobalVerifier } from "#root/omp-plugin/global-verifier.js";
import verifierPlugin from "#root/omp-plugin/index.js";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import { verifierModeCommand } from "#root/omp-plugin/verifier-mode.js";

const execute = promisify(execFile);
const cli = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));

async function profile(context) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-mode-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(cwd);

  return {
    agentDir,
    cwd,
    roster: join(agentDir, "WATCHDOG.yml"),
    guidance: join(agentDir, "verifier", "WATCHDOG.md"),
    preferences: join(agentDir, "verifier", "preferences"),
    launcher: runtimePaths(agentDir).launcher,
  };
}

async function runCli({ agentDir, cwd }, script, ...args) {
  return execute(process.execPath, [script, ...args], {
    cwd,
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });
}

async function loadVerifierCommand(agentDir) {
  let command;
  await verifierPlugin({
    pi: { getAgentDir: () => agentDir },
    setLabel() {},
    on() {},
    registerMessageRenderer() {},
    registerCommand(_name, registered) {
      command = registered;
    },
  });
  return command;
}

async function verifierStatus(command, cwd, args = "status", mode = "tui") {
  let notice;
  await command.handler(args, {
    cwd,
    mode,
    hasUI: false,
    ui: {
      notify: (message) => {
        notice = message;
      },
    },
  });
  return notice;
}

test("a clean profile defaults to on-demand verification and keeps Budget without generating advisor files", async (context) => {
  const local = await profile(context);
  await runCli(local, cli, "tier", "budget");

  const command = await loadVerifierCommand(local.agentDir);

  assert.match(await verifierStatus(command, local.cwd), /Model review: On demand only/);
  assert.equal((await runCli(local, local.launcher, "mode")).stdout, "Verifier mode: command-only\n");
  assert.equal((await runCli(local, local.launcher, "tier")).stdout, "Manual verification tier: budget\n");
  const checks = JSON.parse((await runCli(local, local.launcher, "checks")).stdout);
  assert.ok(checks.checks.some((check) => check.id === "verifier:project-lint"));
  await assert.rejects(runCli(local, local.launcher, "mode", "advisor"), {
    code: 2,
    stderr: /Usage: mode \[command-only\|automatic\]/,
  });
  await assert.rejects(runCli(local, local.launcher, "mode", "automatic-budget"), { code: 2, stderr: /Usage: mode/ });
  await assert.rejects(readFile(join(local.preferences, "mode.json")), { code: "ENOENT" });
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
});

test("loading a legacy advisor profile removes only the marked roster block and byte-exact guidance", async (context) => {
  const local = await profile(context);
  const before =
    "# omp-verifier: generated\ninstructions: |\n  Preserve my custom setup.\n\n\nadvisors:\n  - name: default\n";
  const managed = "# omp-verifier: advisor begin\r\n  - name: verifier\r\n# omp-verifier: advisor end\r\n";
  const after = "\n  - name: learner\n\n\n  - name: verifier\n    instructions: Independently managed\n\n";
  const projectRoster = "advisors:\n  - name: verifier\n";
  const template = await readFile(new URL("../WATCHDOG.md", import.meta.url), "utf8");
  const generated = template.replaceAll("{{OMP_VERIFIER_CLI}}", () => `'${local.launcher}'`);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  await writeFile(join(local.preferences, "mode.json"), JSON.stringify("advisor"));
  await writeFile(local.roster, before + managed + after);
  await writeFile(local.guidance, generated);
  await writeFile(join(local.cwd, "WATCHDOG.yml"), projectRoster);

  const command = await loadVerifierCommand(local.agentDir);

  assert.equal(await readFile(local.roster, "utf8"), before + after);
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
  assert.equal(await readFile(join(local.cwd, "WATCHDOG.yml"), "utf8"), projectRoster);
  assert.equal((await runCli(local, local.launcher, "mode")).stdout, "Verifier mode: command-only\n");
  const status = await verifierStatus(command, local.cwd, "status --details");
  assert.match(status, /Session mode: command-only/);
  assert.match(status, /Saved profile mode: command-only/);
  assert.doesNotMatch(status, /WATCHDOG|Global advisors:|Project advisors:|Advisor guidance:/);

  const customized = `${generated}\n`;
  await writeFile(local.guidance, customized);
  await installGlobalVerifier(local);
  assert.equal(await readFile(local.roster, "utf8"), before + after);
  assert.equal(await readFile(local.guidance, "utf8"), customized);
});

test("when automatic verification is selected, binds one checkout until rollback to on-demand verification", async (context) => {
  // Arrange
  const local = await profile(context);
  await assert.rejects(runCli(local, cli, "mode", "automatic"), { code: 2, stderr: /from a Git checkout/ });
  await execute("git", ["init", "--quiet", local.cwd]);
  await installGlobalVerifier(local);

  // Act
  await runCli(local, cli, "mode", "automatic");
  const configured = await installGlobalVerifier(local);
  const status = await collectGlobalVerifierStatus(local);

  // Assert
  assert.deepEqual(configured.projectRoots, [local.cwd]);
  assert.deepEqual(status.projectRoots, [local.cwd]);
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
  await runCli(local, local.launcher, "mode", "command-only");
  assert.equal((await runCli(local, local.launcher, "mode")).stdout, "Verifier mode: command-only\n");
});

test("when automatic verification adds a checkout to the legacy selection, keeps both saved but applies only the loaded selection", async (context) => {
  // Arrange
  const local = await profile(context);
  const nested = join(local.cwd, "nested");
  const other = join(local.cwd, "other");
  await mkdir(nested);
  await mkdir(other);
  await execute("git", ["init", "--quiet", local.cwd]);
  await execute("git", ["init", "--quiet", other]);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  await writeFile(
    join(local.preferences, "mode.json"),
    JSON.stringify({ mode: "automatic-budget", projectRoot: local.cwd }),
  );
  await writeFile(local.roster, "advisors:\n  - name: learner\n");

  const command = await loadVerifierCommand(local.agentDir);

  // Act
  const inside = await verifierStatus(command, nested);
  const outside = await verifierStatus(command, other);
  const headless = await verifierStatus(command, local.cwd, "status", "print");
  const modeOptions = command.getArgumentCompletions("mode aut");
  const removeOption = command.getArgumentCompletions("mode automatic rem");
  await verifierModeCommand(["automatic"], local.agentDir, other);
  const pending = await verifierStatus(command, local.cwd);
  const pendingOutside = await verifierStatus(command, other);
  const details = await verifierStatus(command, local.cwd, "status --details");
  const saved = await runCli(local, cli, "mode");
  const removed = await runCli({ ...local, cwd: other }, cli, "mode", "automatic", "remove");
  const remaining = await runCli(local, cli, "mode");
  await runCli(local, cli, "mode", "automatic", "remove");
  const rolledBack = await runCli(local, cli, "mode");

  // Assert
  assert.match(inside, /Automatic checks: Formatting and lint after edits \(no model\)/);
  assert.match(inside, /Model review: On demand only/);
  assert.doesNotMatch(inside, /Loaded plugin:|Advisor guidance:|WATCHDOG/);
  assert.ok(!inside.includes(local.cwd));
  assert.match(outside, /Verification here: On demand/);
  assert.match(outside, /Off here \(not in the active checkout selection\)/);
  assert.match(outside, /\/verifier mode automatic, then restart OMP/);
  assert.match(headless, /Off in this type of OMP session/);
  assert.doesNotMatch(headless, /\/verifier mode automatic/);
  assert.deepEqual(
    modeOptions.map(({ value }) => value),
    ["mode automatic"],
  );
  assert.deepEqual(
    removeOption.map(({ value }) => value),
    ["mode automatic remove"],
  );
  assert.match(pending, /Automatic checks:[\s\S]*changed automatic checkout selection\. Restart OMP to apply/);
  assert.match(pendingOutside, /Off here[\s\S]*Profile change pending:/);
  assert.doesNotMatch(pendingOutside, /\/verifier mode automatic/);
  assert.ok(details.includes(`Active automatic checkout: ${local.cwd}\n`));
  assert.ok(details.includes(`Saved automatic checkout: ${other}\n`));
  assert.ok(saved.stdout.includes(`Automatic checkout: ${local.cwd}\n`));
  assert.ok(saved.stdout.includes(`Automatic checkout: ${other}\n`));
  assert.match(removed.stdout, /Removed automatic checkout:/);
  assert.equal(remaining.stdout, `Verifier mode: automatic\nAutomatic checkout: ${local.cwd}\n`);
  assert.equal(rolledBack.stdout, "Verifier mode: command-only\n");
  assert.equal(await readFile(local.roster, "utf8"), "advisors:\n  - name: learner\n");
});

test("when legacy automatic mode has multiple opt-ins, preserves the other checkout and the manual tier", async (context) => {
  // Arrange
  const local = await profile(context);
  const other = join(local.cwd, "other");
  await execute("git", ["init", "--quiet", local.cwd]);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  const preference = join(local.preferences, "mode.json");
  await writeFile(preference, JSON.stringify({ mode: "automatic-budget", projectRoots: [local.cwd, other] }));
  await runCli(local, cli, "tier", "balanced");

  // Act
  await runCli(local, cli, "mode", "automatic", "remove");

  // Assert
  assert.equal((await runCli(local, cli, "mode")).stdout, `Verifier mode: automatic\nAutomatic checkout: ${other}\n`);
  assert.equal((await runCli(local, cli, "tier")).stdout, "Manual verification tier: balanced\n");
});

test("invalid saved mode fails closed, does not destroy manual runtime, and is recoverable with an explicit mode", async (context) => {
  const local = await profile(context);
  await installGlobalVerifier(local);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  const preference = join(local.preferences, "mode.json");
  await writeFile(preference, "{invalid");

  await assert.rejects(installGlobalVerifier(local), /Invalid saved verifier mode/);
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
  const checks = JSON.parse((await runCli(local, local.launcher, "checks")).stdout);
  assert.ok(checks.checks.some((check) => check.id === "verifier:project-lint"));

  await writeFile(preference, JSON.stringify("unexpected"));
  await assert.rejects(runCli(local, local.launcher, "mode"), { code: 2, stderr: /Invalid saved verifier mode/ });
  await verifierModeCommand(["command-only"], local.agentDir);
  const status = await collectGlobalVerifierStatus(local);
  assert.equal(status.mode, "command-only");
});
