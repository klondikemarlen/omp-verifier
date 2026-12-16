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

test("when starting with a clean profile and a saved Budget tier, keeps verification on demand and does not generate advisor files", async (context) => {
  // Arrange
  const local = await profile(context);
  await runCli(local, cli, "tier", "budget");

  // Act
  const command = await loadVerifierCommand(local.agentDir);

  // Assert
  assert.match(await verifierStatus(command, local.cwd), /Model review: On demand only/);
  assert.equal((await runCli(local, local.launcher, "mode")).stdout, "Verifier mode: command-only\n");
  assert.equal((await runCli(local, local.launcher, "tier")).stdout, "Manual verification tier: budget\n");
  const checks = JSON.parse((await runCli(local, local.launcher, "checks")).stdout);
  assert.ok(checks.checks.some((check) => check.id === "verifier:project-lint"));
  await assert.rejects(runCli(local, local.launcher, "mode", "advisor"), {
    code: 2,
    stderr: /Usage: mode/,
  });
  await assert.rejects(runCli(local, local.launcher, "mode", "automatic-budget"), { code: 2, stderr: /Usage: mode/ });
  await assert.rejects(readFile(join(local.preferences, "mode.json")), { code: "ENOENT" });
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
});

async function retiredGuidance(launcher) {
  const template = await readFile(new URL("./fixtures/retired-verifier-watchdog.txt", import.meta.url), "utf8");
  return template.replaceAll("{{OMP_VERIFIER_CLI}}", () => `'${launcher}'`);
}

test("when upgrading an advisor profile, removes only the marked roster entry and preserves custom guidance", async (context) => {
  // Arrange
  const local = await profile(context);
  const before =
    "# omp-verifier: generated\ninstructions: |\n  Preserve my custom setup.\n\n\nadvisors:\n  - name: default\n";
  const managed = "# omp-verifier: advisor begin\r\n  - name: verifier\r\n# omp-verifier: advisor end\r\n";
  const after = "\n  - name: learner\n\n\n  - name: verifier\n    instructions: Independently managed\n\n";
  const projectRoster = "advisors:\n  - name: verifier\n";
  const customized = `${await retiredGuidance(local.launcher)}\n`;
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  await writeFile(join(local.preferences, "mode.json"), JSON.stringify("advisor"));
  await writeFile(local.roster, before + managed + after);
  await writeFile(local.guidance, customized);
  await writeFile(join(local.cwd, "WATCHDOG.yml"), projectRoster);

  // Act
  const command = await loadVerifierCommand(local.agentDir);
  const status = await verifierStatus(command, local.cwd, "status --details");

  // Assert
  assert.equal(await readFile(local.roster, "utf8"), before + after);
  assert.equal(await readFile(local.guidance, "utf8"), customized);
  assert.equal(await readFile(join(local.cwd, "WATCHDOG.yml"), "utf8"), projectRoster);
  assert.equal((await runCli(local, local.launcher, "mode")).stdout, "Verifier mode: command-only\n");
  assert.match(status, /Profile mode: command-only/);
  assert.doesNotMatch(status, /WATCHDOG|Global advisors:|Project advisors:|Advisor guidance:/);
});

test("when upgrading exact generated advisor guidance, removes the retired prompt", async (context) => {
  // Arrange
  const local = await profile(context);
  await mkdir(join(local.agentDir, "verifier"), { recursive: true, mode: 0o700 });
  await writeFile(local.guidance, await retiredGuidance(local.launcher));

  // Act
  await loadVerifierCommand(local.agentDir);

  // Assert
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
});

test("when global Automatic is enabled, already-open sessions share mode and tier across Git checkouts", async (context) => {
  // Arrange
  const local = await profile(context);
  const other = join(local.cwd, "other");
  await mkdir(other);
  await execute("git", ["init", "--quiet", local.cwd]);
  await execute("git", ["init", "--quiet", other]);
  const first = await loadVerifierCommand(local.agentDir);
  const second = await loadVerifierCommand(local.agentDir);

  // Act
  const before = await verifierStatus(second, other);
  const consent = await verifierStatus(first, local.cwd, "mode automatic");
  const stillOff = await verifierStatus(second, other);
  await assert.rejects(runCli(local, cli, "mode", "automatic", "--allow-project-tools", "--tier", "quality"), {
    code: 2,
    stderr: /Allowed choices are budget, balanced/,
  });
  await verifierStatus(first, local.cwd, "mode automatic --allow-project-tools");
  await verifierStatus(second, other, "tier budget");
  const inside = await verifierStatus(first, local.cwd);
  await runCli(local, cli, "mode", "automatic", "--allow-project-tools", "--tier", "balanced");
  const elsewhere = await verifierStatus(second, other);
  await runCli(local, cli, "mode", "automatic", "--allow-project-tools", "--tier", "balanced", "--allow-model-review");
  const optedIn = await verifierStatus(second, other);
  const headless = await verifierStatus(first, local.cwd, "status", "print");
  const outsideGit = await verifierStatus(first, local.agentDir);
  await runCli(local, cli, "mode", "command-only");
  const rolledBack = await verifierStatus(second, other);

  // Assert
  assert.match(before, /After edits: Off/);
  assert.match(consent, /all eligible Git checkouts, including project-local configs and plugins/);
  assert.equal(stillOff, before);
  assert.match(inside, /After edits: Budget · format and lint\nRun now: \/verifier run · Budget/);
  assert.match(inside, /Model review: On demand only/);
  assert.match(elsewhere, /After edits: Balanced · format, lint, and file checks\nRun now: \/verifier run · Budget/);
  assert.match(elsewhere, /Model review: On demand · enable with --allow-model-review/);
  assert.match(optedIn, /Model review: After edits · up to one eligible low-cost check/);
  assert.match(headless, /After edits: Off here \(Balanced needs an interactive OMP session\)/);
  assert.match(outsideGit, /After edits: Off here \(Balanced needs a Git checkout\)/);
  assert.match(rolledBack, /After edits: Off\nRun now: \/verifier run · Budget/);
  assert.deepEqual(
    first.getArgumentCompletions("mode automatic --allow-project-tools --tier ba").map(({ label }) => label),
    ["balanced"],
  );
  assert.deepEqual(
    first.getArgumentCompletions("mode automatic --all").map(({ value }) => value),
    ["mode automatic --allow-project-tools"],
  );
  assert.deepEqual(first.getArgumentCompletions("mode automatic rem"), []);
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
});

test("when upgrading an enrolled checkout, leaves Automatic off until explicit global consent", async (context) => {
  // Arrange
  const local = await profile(context);
  await execute("git", ["init", "--quiet", local.cwd]);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  const preference = join(local.preferences, "mode.json");
  const legacy = JSON.stringify({ mode: "automatic-budget", projectRoots: [local.cwd] });
  await writeFile(preference, legacy);
  await runCli(local, cli, "tier", "quality");
  const command = await loadVerifierCommand(local.agentDir);

  // Act
  const status = await verifierStatus(command, local.cwd);
  await assert.rejects(runCli(local, cli, "mode", "automatic"), {
    code: 2,
    stderr: /project-local configs and plugins/,
  });
  const unchanged = await readFile(preference, "utf8");
  const enabled = await runCli({ ...local, cwd: local.agentDir }, cli, "mode", "automatic", "--allow-project-tools");

  // Assert
  assert.match(status, /After edits: Off\nRun now: \/verifier run · Quality/);
  assert.match(status, /Checkout-only Automatic was retired/);
  assert.equal(unchanged, legacy);
  assert.match(enabled.stdout, /Verifier mode: automatic/);
  assert.match(
    await verifierStatus(command, local.cwd),
    /After edits: Budget · format and lint\nRun now: \/verifier run · Quality/,
  );
});

test("when the saved mode is invalid, preserves manual verification and accepts an explicit reset to on demand", async (context) => {
  // Arrange
  const local = await profile(context);
  await installGlobalVerifier(local);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  const preference = join(local.preferences, "mode.json");
  await writeFile(preference, "{invalid");

  // Act
  const command = await loadVerifierCommand(local.agentDir);
  const unreadableStatus = await verifierStatus(command, local.cwd);

  // Assert
  assert.match(unreadableStatus, /Saved mode unreadable/);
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
