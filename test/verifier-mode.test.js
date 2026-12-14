import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { collectGlobalVerifierStatus, installGlobalVerifier } from "#root/omp-plugin/global-verifier.js";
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
  await assert.rejects(runCli(local, cli, "mode", "automatic"), { code: 2, stderr: /Usage: mode/ });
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
  const { lines } = formatVerifierStatus(status, { activeMode: "advisor", details: true });
  assert.ok(lines.includes("Configured mode: command-only"));
  assert.ok(lines.includes("Session mode: advisor"));
  assert.ok(lines.includes("Global verifier advisor: Present in roster"));
  assert.ok(lines.includes("Global advisors: default, learner, verifier"));
  assert.ok(lines.includes("Project advisors: verifier"));
  assert.ok(!lines.some((line) => line.startsWith("Restore managed setup:")));
});

test("when automatic Budget is selected, binds one checkout and leaves the advisor off until manual rollback", async (context) => {
  // Arrange
  const local = await profile(context);
  await assert.rejects(runCli(local, cli, "mode", "automatic-budget"), { code: 2, stderr: /from the Git checkout/ });
  await execute("git", ["init", "--quiet", local.cwd]);
  await installGlobalVerifier(local);

  // Act
  await runCli(local, cli, "mode", "automatic-budget");
  const configured = await installGlobalVerifier(local);
  const status = await collectGlobalVerifierStatus(local.cwd, local);

  // Assert
  assert.equal(configured.projectRoot, local.cwd);
  assert.ok(formatVerifierStatus(status).lines.includes(`Automatic Budget checkout: ${local.cwd}`));
  assert.doesNotMatch(await readFile(local.roster, "utf8"), /name: verifier/);
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
  await runCli(local, local.launcher, "mode", "command-only");
  assert.equal((await runCli(local, local.launcher, "mode")).stdout, "Verifier mode: command-only\n");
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
  assert.ok(formatVerifierStatus(status).lines.includes("Global verifier advisor: Not in roster"));
});
