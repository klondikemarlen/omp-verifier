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
import { formatVerifierStatus } from "#root/omp-plugin/slash-command-reports.js";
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

test("command-only saved before installation keeps the manual runtime and Budget tier without creating advisor files", async (context) => {
  const local = await profile(context);
  assert.equal((await runCli(local, cli, "mode")).stdout, "Verifier mode: advisor\n");
  await runCli(local, cli, "tier", "budget");

  const { stdout } = await runCli(local, cli, "mode", "command-only");
  assert.match(stdout, /Verifier mode: command-only/);
  assert.match(stdout, /Restart OMP/);
  await assert.rejects(runCli(local, cli, "mode", "automatic-budget"), { code: 2, stderr: /Usage: mode/ });
  await assert.rejects(readFile(local.launcher), { code: "ENOENT" });

  await installGlobalVerifier(local);

  assert.equal((await runCli(local, local.launcher, "mode")).stdout, "Verifier mode: command-only\n");
  assert.equal((await runCli(local, local.launcher, "tier")).stdout, "Manual verification tier: budget\n");
  const checks = JSON.parse((await runCli(local, local.launcher, "checks")).stdout);
  assert.ok(checks.checks.some((check) => check.id === "verifier:project-lint"));
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });

  await runCli(local, local.launcher, "mode", "advisor");
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await installGlobalVerifier(local);
  assert.match(
    await readFile(local.roster, "utf8"),
    /advisors:\n {2}- name: default\n\n# omp-verifier: advisor begin\n {2}- name: verifier/,
  );
  assert.match(await readFile(local.guidance, "utf8"), /omp-verifier\.mjs/);
});

test("command-only immediately removes only the marked advisor and unchanged guidance, including on repeated setup", async (context) => {
  const local = await profile(context);
  await installGlobalVerifier(local);
  const before =
    "# omp-verifier: generated\ninstructions: |\n  Preserve my custom setup.\n\n\nadvisors:\n  - name: default\n";
  const managed = "# omp-verifier: advisor begin\n  - name: verifier\n# omp-verifier: advisor end\n";
  const after = "\n  - name: learner\n\n\n  - name: verifier\n    instructions: Independently managed\n\n";
  const projectRoster = "advisors:\n  - name: verifier\n";
  await writeFile(local.roster, before + managed + after);
  await writeFile(join(local.cwd, "WATCHDOG.yml"), projectRoster);

  const result = await verifierModeCommand(["command-only"], local.agentDir);

  assert.match(result, /Removed the managed verifier advisor/);
  assert.equal(await readFile(local.roster, "utf8"), before + after);
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
  assert.equal(await readFile(join(local.cwd, "WATCHDOG.yml"), "utf8"), projectRoster);

  await writeFile(local.guidance, "User-authored guidance\n");
  await installGlobalVerifier(local);
  assert.equal(await readFile(local.roster, "utf8"), before + after);
  assert.equal(await readFile(local.guidance, "utf8"), "User-authored guidance\n");

  const status = await collectGlobalVerifierStatus(local.cwd, local);
  const { lines } = formatVerifierStatus(status, { active: { mode: "advisor" }, details: true });
  assert.ok(lines.includes("Configured mode: command-only"));
  assert.ok(lines.includes("Session mode: advisor"));
  assert.ok(lines.includes("Saved for the next OMP session: command-only. Restart to apply."));
  assert.ok(lines.includes("Global advisors: default, learner, verifier"));
  assert.ok(lines.includes("Project advisors: verifier"));
  assert.ok(!lines.some((line) => line.includes("incomplete")));
});

test("when automatic verification is selected, binds one checkout and leaves the advisor off until manual rollback", async (context) => {
  // Arrange
  const local = await profile(context);
  await assert.rejects(runCli(local, cli, "mode", "automatic"), { code: 2, stderr: /from a Git checkout/ });
  await execute("git", ["init", "--quiet", local.cwd]);
  await installGlobalVerifier(local);

  // Act
  await runCli(local, cli, "mode", "automatic");
  const configured = await installGlobalVerifier(local);
  const status = await collectGlobalVerifierStatus(local.cwd, local);

  // Assert
  assert.deepEqual(configured.projectRoots, [local.cwd]);
  assert.deepEqual(status.projectRoots, [local.cwd]);
  assert.doesNotMatch(await readFile(local.roster, "utf8"), /name: verifier/);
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

  let command;
  let notice;
  await verifierPlugin({
    pi: { getAgentDir: () => local.agentDir },
    setLabel() {},
    on() {},
    registerMessageRenderer() {},
    registerCommand(_name, registered) {
      command = registered;
    },
  });
  const statusAt = async (cwd, args = "status") => {
    await command.handler(args, {
      cwd,
      mode: "tui",
      hasUI: false,
      ui: {
        notify: (message) => {
          notice = message;
        },
      },
    });
    return notice;
  };

  // Act
  const inside = await statusAt(nested);
  const outside = await statusAt(other);
  const modeOptions = command.getArgumentCompletions("mode aut");
  const removeOption = command.getArgumentCompletions("mode automatic rem");
  await verifierModeCommand(["automatic"], local.agentDir, other);
  const pending = await statusAt(local.cwd);
  const pendingOutside = await statusAt(other);
  const details = await statusAt(local.cwd, "status --details");
  const saved = await runCli(local, cli, "mode");
  const removed = await runCli({ ...local, cwd: other }, cli, "mode", "automatic", "remove");
  const remaining = await runCli(local, cli, "mode");
  await runCli(local, cli, "mode", "automatic", "remove");
  const rolledBack = await runCli(local, cli, "mode");

  // Assert
  assert.match(inside, /Automatic checks: Formatting and lint after edits \(no model\)/);
  assert.match(inside, /Model review: Off for the managed Verifier advisor/);
  assert.match(inside, /Other advisors: See \/advisor status/);
  assert.doesNotMatch(inside, /Loaded plugin:|Advisor guidance:|WATCHDOG/);
  assert.ok(!inside.includes(local.cwd));
  assert.match(outside, /Verification here: On demand/);
  assert.doesNotMatch(outside, /Automatic checks: Formatting/);
  assert.deepEqual(
    modeOptions.map(({ value }) => value),
    ["mode automatic"],
  );
  assert.deepEqual(
    removeOption.map(({ value }) => value),
    ["mode automatic remove"],
  );
  assert.match(pending, /Automatic checks:[\s\S]*changed automatic checkout selection\. Restart to apply/);
  assert.match(pendingOutside, /Verification here: On demand/);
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
  assert.doesNotMatch(await readFile(local.roster, "utf8"), /name: verifier/);
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
  const checks = JSON.parse((await runCli(local, local.launcher, "checks")).stdout);
  assert.ok(checks.checks.some((check) => check.id === "verifier:project-lint"));

  await writeFile(preference, JSON.stringify("unexpected"));
  await assert.rejects(runCli(local, local.launcher, "mode"), { code: 2, stderr: /Invalid saved verifier mode/ });
  await verifierModeCommand(["command-only"], local.agentDir);
  const status = await collectGlobalVerifierStatus(local.cwd, local);
  assert.equal(status.mode, "command-only");
});
