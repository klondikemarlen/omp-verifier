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

import { verifierModeCommand, verifierTierCommand } from "#root/omp-plugin/verifier-mode.js";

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
  assert.equal((await runCli(local, local.launcher, "mode")).stdout, "Verifier mode: manual\nVerifier tier: budget\n");
  assert.equal((await runCli(local, local.launcher, "tier")).stdout, "Verifier tier: budget\n");
  const checks = JSON.parse((await runCli(local, local.launcher, "checks")).stdout);
  assert.ok(checks.checks.some((check) => check.id === "verifier:project-lint"));
  await assert.rejects(runCli(local, local.launcher, "mode", "advisor"), {
    code: 2,
    stderr: /Usage: mode/,
  });
  await assert.rejects(runCli(local, local.launcher, "mode", "automatic-budget"), { code: 2, stderr: /Usage: mode/ });
  assert.match((await runCli(local, cli, "mode")).stdout, /mode: manual\nVerifier tier: budget/);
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
  assert.match((await runCli(local, local.launcher, "mode")).stdout, /Verifier mode: manual/);
  assert.match(status, /Mode: Manual/);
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
    stderr: /unknown option.*--tier/i,
  });
  await verifierStatus(first, local.cwd, "mode automatic --allow-project-tools");
  await verifierStatus(second, other, "tier budget");
  const inside = await verifierStatus(first, local.cwd);
  await assert.rejects(runCli(local, cli, "mode", "automatic", "--allow-project-tools", "--allow-model-review"), {
    code: 2,
    stderr: /requires tier balanced or quality/,
  });
  await runCli(local, cli, "tier", "balanced");
  const elsewhere = await verifierStatus(second, other);
  await runCli(local, cli, "mode", "automatic", "--allow-project-tools", "--allow-model-review");
  const optedIn = await verifierStatus(second, other);
  const headless = await verifierStatus(first, local.cwd, "status", "print");
  const outsideGit = await verifierStatus(first, local.agentDir);
  await runCli(local, cli, "mode", "manual");
  const rolledBack = await verifierStatus(second, other);

  // Assert
  assert.match(before, /After edits: Off/);
  assert.match(consent, /all eligible Git checkouts, including project-local configs and plugins/);
  assert.equal(stillOff, before);
  assert.match(inside, /Tier: Budget/);
  assert.match(inside, /After edits: Format and lint/);
  assert.match(inside, /Model review: On demand only/);
  assert.match(elsewhere, /Tier: Balanced/);
  assert.match(elsewhere, /After edits: Format, lint, and file checks/);
  assert.match(elsewhere, /Model review: On demand · after-edit sharing not enabled/);
  assert.match(optedIn, /Model review: After edits · up to one eligible low-cost check/);
  assert.match(headless, /After edits: Off here \(needs an interactive OMP session\)/);
  assert.match(outsideGit, /After edits: Off here \(needs a Git checkout\)/);
  assert.match(rolledBack, /After edits: Off/);
  assert.match(rolledBack, /Tier: Balanced/);
  assert.deepEqual(
    first.getArgumentCompletions("mode automatic --allow-project-tools --allow").map(({ label }) => label),
    ["--allow-model-review"],
  );
  assert.deepEqual(
    first.getArgumentCompletions("mode automatic --all").map(({ value }) => value),
    ["mode automatic --allow-project-tools"],
  );
  assert.deepEqual(first.getArgumentCompletions("mode automatic rem"), []);
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
});

test("when enabling Automatic with Quality already saved, applies all draft checks without model sharing", async (context) => {
  // Arrange
  const local = await profile(context);
  await execute("git", ["init", "--quiet", local.cwd]);
  await runCli(local, cli, "tier", "quality");
  const command = await loadVerifierCommand(local.agentDir);

  // Act
  await verifierStatus(command, local.cwd, "mode automatic --allow-project-tools");

  // Assert
  const status = await verifierStatus(command, local.cwd);
  assert.match(status, /Mode: Automatic\nTier: Quality\nAfter edits: All applicable draft checks\n/);
  assert.match(status, /^Model review: On demand · opt in for after-edit review via OMP smol$/m);
});

test("when explicitly enabling model review at Automatic Quality, reports its full scope through OMP smol", async (context) => {
  // Arrange
  const local = await profile(context);
  await execute("git", ["init", "--quiet", local.cwd]);
  const command = await loadVerifierCommand(local.agentDir);
  await verifierStatus(command, local.cwd, "mode automatic --allow-project-tools");
  await verifierStatus(command, local.cwd, "tier quality");

  // Act
  await runCli(local, cli, "mode", "automatic", "--allow-project-tools", "--allow-model-review");

  // Assert
  const status = await verifierStatus(command, local.cwd);
  assert.match(status, /Mode: Automatic\nTier: Quality\nAfter edits: All applicable draft checks\n/);
  assert.match(status, /^Model review: After edits · all applicable rules via OMP smol$/m);
});

test("when selecting the already-active Quality tier again, preserves its model sharing consent", async (context) => {
  // Arrange
  const { agentDir } = await profile(context);
  await verifierTierCommand(["quality"], agentDir);
  await verifierModeCommand(["automatic", "--allow-project-tools", "--allow-model-review"], agentDir);

  // Act
  await verifierTierCommand(["quality"], agentDir);

  // Assert
  assert.match(await verifierModeCommand([], agentDir), /tier: quality\nAutomatic model review: enabled/);
});

test("when switching from Balanced to Quality, does not widen the existing model sharing consent", async (context) => {
  // Arrange
  const { agentDir } = await profile(context);
  await verifierModeCommand(["automatic", "--allow-project-tools", "--allow-model-review"], agentDir);

  // Act
  await verifierTierCommand(["quality"], agentDir);

  // Assert
  assert.equal(await verifierModeCommand([], agentDir), "Verifier mode: automatic\nVerifier tier: quality");
});

test("when switching from Quality to Balanced, revokes model sharing consent", async (context) => {
  // Arrange
  const { agentDir } = await profile(context);
  await verifierTierCommand(["quality"], agentDir);
  await verifierModeCommand(["automatic", "--allow-project-tools", "--allow-model-review"], agentDir);

  // Act
  await verifierTierCommand(["balanced"], agentDir);

  // Assert
  assert.equal(await verifierModeCommand([], agentDir), "Verifier mode: automatic\nVerifier tier: balanced");
});

test("when leaving Automatic Quality for Manual, clears the saved model sharing consent", async (context) => {
  // Arrange
  const { agentDir, preferences } = await profile(context);
  await verifierTierCommand(["quality"], agentDir);
  await verifierModeCommand(["automatic", "--allow-project-tools", "--allow-model-review"], agentDir);

  // Act
  await verifierModeCommand(["manual"], agentDir);

  // Assert
  const { modelReview } = JSON.parse(await readFile(join(preferences, "mode.json"), "utf8"));
  assert.equal(modelReview, false);
});

test("when reading old settings with an invalid Automatic Quality combination, does not activate it", async (context) => {
  // Arrange
  const local = await profile(context);
  const command = await loadVerifierCommand(local.agentDir);
  await execute("git", ["init", "--quiet", local.cwd]);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  await writeFile(
    join(local.preferences, "mode.json"),
    JSON.stringify({
      version: 1,
      mode: "automatic",
      tier: "quality",
      modelReview: true,
    }),
  );

  // Act
  const status = await verifierStatus(command, local.cwd);

  // Assert
  assert.match(status, /^Saved settings unreadable\./m);
  assert.match(status, /^After edits: Off$/m);
  assert.match(status, /^Model review: On demand only$/m);
});

test("when upgrading old settings with valid Automatic Balanced consent, retains that consent", async (context) => {
  // Arrange
  const { agentDir, preferences } = await profile(context);
  await mkdir(preferences, { recursive: true, mode: 0o700 });
  await writeFile(
    join(preferences, "mode.json"),
    JSON.stringify({
      version: 1,
      mode: "automatic",
      tier: "balanced",
      modelReview: true,
    }),
  );

  // Act
  await verifierTierCommand(["balanced"], agentDir);

  // Assert
  assert.match(await verifierModeCommand([], agentDir), /tier: balanced\nAutomatic model review: enabled/);
});

test("when legacy tiers disagree, keeps the active tier for runs and drops sharing after switching to Budget", async (context) => {
  // Arrange
  const local = await profile(context);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  const active = { mode: "automatic", automaticTier: "balanced", modelReview: true };
  await writeFile(join(local.preferences, "mode.json"), JSON.stringify(active));
  await writeFile(join(local.preferences, "manual-tier.json"), JSON.stringify("quality"));

  // Act
  const upgraded = await runCli(local, cli, "mode");
  const repeated = await runCli(local, cli, "mode", "automatic");
  await runCli(local, cli, "tier", "budget");
  const budget = await runCli(local, cli, "mode");
  await runCli(local, cli, "tier", "balanced");
  const restored = await runCli(local, cli, "mode");

  // Assert
  assert.match(upgraded.stdout, /tier: balanced\nAutomatic model review: enabled/);
  assert.equal(repeated.stdout, upgraded.stdout);
  assert.equal(budget.stdout, "Verifier mode: automatic\nVerifier tier: budget\n");
  assert.equal(restored.stdout, "Verifier mode: automatic\nVerifier tier: balanced\n");
});

test("when enabling Automatic and updating the tier concurrently, preserves both profile choices", async (context) => {
  // Arrange
  const local = await profile(context);

  // Act
  await Promise.all([
    runCli(local, cli, "mode", "automatic", "--allow-project-tools"),
    runCli(local, cli, "tier", "budget"),
  ]);
  const profileMode = await runCli(local, cli, "mode");

  // Assert
  assert.equal(profileMode.stdout, "Verifier mode: automatic\nVerifier tier: budget\n");
});

test("when upgrading an enrolled checkout, leaves Automatic off until explicit global consent", async (context) => {
  // Arrange
  const local = await profile(context);
  await execute("git", ["init", "--quiet", local.cwd]);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  const preference = join(local.preferences, "mode.json");
  const legacy = JSON.stringify({ mode: "automatic-budget", projectRoots: [local.cwd] });
  await writeFile(preference, legacy);
  await writeFile(join(local.preferences, "manual-tier.json"), JSON.stringify("quality"));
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
  assert.match(status, /Tier: Quality/);
  assert.match(status, /After edits: Off/);
  assert.match(status, /Checkout-only Automatic was retired/);
  assert.equal(unchanged, legacy);
  assert.match(enabled.stdout, /Verifier mode: automatic\nVerifier tier: quality/);
  assert.match(await verifierStatus(command, local.cwd), /After edits: All applicable draft checks/);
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
  assert.match(unreadableStatus, /Saved settings unreadable/);
  await assert.rejects(readFile(local.roster), { code: "ENOENT" });
  await assert.rejects(readFile(local.guidance), { code: "ENOENT" });
  const checks = JSON.parse((await runCli(local, local.launcher, "checks")).stdout);
  assert.ok(checks.checks.some((check) => check.id === "verifier:project-lint"));

  await writeFile(preference, JSON.stringify("unexpected"));
  await assert.rejects(runCli(local, local.launcher, "mode"), { code: 2, stderr: /Invalid saved verifier mode/ });
  await verifierModeCommand(["manual"], local.agentDir);
  const status = await collectGlobalVerifierStatus(local);
  assert.equal(status.mode, "manual");
});
