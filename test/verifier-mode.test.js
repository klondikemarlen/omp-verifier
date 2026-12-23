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
  await verifierStatus(first, local.cwd, "mode automatic --allow-project-tools");
  await verifierStatus(second, other, "tier budget");
  const inside = await verifierStatus(first, local.cwd);
  await runCli(local, cli, "tier", "balanced");
  const elsewhere = await verifierStatus(second, other);
  const headless = await verifierStatus(first, local.cwd, "status", "print");
  const outsideGit = await verifierStatus(first, local.agentDir);
  await runCli(local, cli, "mode", "manual");
  const rolledBack = await verifierStatus(second, other);

  // Assert
  assert.match(inside, /Tier: Budget\nAfter edits: Applicable scripts and low-cost model checks \(@tiny\)/);
  assert.match(inside, /^Model review: After edits$/m);
  assert.match(elsewhere, /Tier: Balanced\nAfter edits: Budget plus medium-cost model checks \(@smol\)/);
  assert.match(elsewhere, /^Model review: After edits$/m);
  assert.match(headless, /After edits: Off here \(needs an interactive OMP session\)/);
  assert.match(outsideGit, /After edits: Off here \(needs a Git checkout\)/);
  assert.match(rolledBack, /Tier: Balanced\nAfter edits: Off/);
});

test("when enabling Automatic with Quality already saved, status explains its model checks and source sharing", async (context) => {
  // Arrange
  const local = await profile(context);
  await execute("git", ["init", "--quiet", local.cwd]);
  await runCli(local, cli, "tier", "quality");
  const command = await loadVerifierCommand(local.agentDir);

  // Act
  await verifierStatus(command, local.cwd, "mode automatic --allow-project-tools");
  const status = await verifierStatus(command, local.cwd);

  // Assert
  assert.match(
    status,
    /^Mode: Automatic\nTier: Quality\nAfter edits: Balanced plus high-cost and unlabeled model checks \(@advisor\)$/m,
  );
  assert.match(status, /^Model review: After edits$/m);
  assert.match(status, /^Model checks send bounded source evidence to configured model providers\.$/m);
  assert.match(status, /^Model calls may incur costs\.$/m);
});

test("when changing the tier of an upgraded Automatic profile, does not reactivate Automatic", async (context) => {
  // Arrange
  const { agentDir, preferences } = await profile(context);
  await mkdir(preferences, { recursive: true, mode: 0o700 });
  const preference = join(preferences, "mode.json");
  await writeFile(
    preference,
    JSON.stringify({
      version: 2,
      mode: "automatic",
      tier: "balanced",
      modelReview: true,
    }),
  );

  // Act
  await verifierTierCommand(["quality"], agentDir);

  // Assert
  const saved = JSON.parse(await readFile(preference, "utf8"));
  assert.deepEqual(saved, {
    version: 3,
    mode: "manual",
    tier: "quality",
  });
});

const legacyAutomaticProfiles = [
  {
    release: "v2 Quality with prior sharing consent",
    saved: {
      version: 2,
      mode: "automatic",
      tier: "quality",
      modelReview: true,
    },
    tier: "quality",
  },
  {
    release: "v2 Budget without prior sharing consent",
    saved: {
      version: 2,
      mode: "automatic",
      tier: "budget",
      modelReview: false,
    },
    tier: "budget",
  },
  {
    release: "v1 Balanced",
    saved: {
      version: 1,
      mode: "automatic",
      tier: "balanced",
      modelReview: true,
    },
    tier: "balanced",
  },
  {
    release: "early global Automatic with a distinct automatic tier",
    saved: {
      mode: "automatic",
      automaticTier: "balanced",
      modelReview: true,
    },
    tier: "balanced",
  },
  {
    release: "early global Automatic without a tier",
    saved: "automatic",
    tier: "budget",
  },
];

for (const { release, saved, tier } of legacyAutomaticProfiles) {
  test(`when upgrading ${release}, starts in Manual at the same tier`, async (context) => {
    // Arrange
    const { agentDir, preferences } = await profile(context);
    await mkdir(preferences, { recursive: true, mode: 0o700 });
    await writeFile(join(preferences, "mode.json"), JSON.stringify(saved));
    await writeFile(join(preferences, "manual-tier.json"), JSON.stringify("quality"));

    // Act
    const mode = await verifierModeCommand([], agentDir);

    // Assert
    assert.match(mode, new RegExp(`^Verifier mode: manual\\nVerifier tier: ${tier}$`, "m"));
    assert.match(mode, /^Automatic was switched to Manual at the same tier\. Re-enable it to opt in\.$/m);
    assert.match(mode, /^To re-enable: mode automatic --allow-project-tools$/m);
  });
}

test("when reactivating an upgraded Automatic profile and updating the tier concurrently, preserves both choices", async (context) => {
  // Arrange
  const local = await profile(context);
  await mkdir(local.preferences, { recursive: true, mode: 0o700 });
  const preference = join(local.preferences, "mode.json");
  await writeFile(
    preference,
    JSON.stringify({
      version: 2,
      mode: "automatic",
      tier: "balanced",
      modelReview: false,
    }),
  );

  // Act
  await Promise.all([
    runCli(local, cli, "mode", "automatic", "--allow-project-tools"),
    runCli(local, cli, "tier", "budget"),
  ]);

  // Assert
  const saved = JSON.parse(await readFile(preference, "utf8"));
  assert.deepEqual(saved, {
    version: 3,
    mode: "automatic",
    tier: "budget",
  });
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
    stderr: /Model checks send bounded source evidence to configured model providers\.\nModel calls may incur costs\./,
  });
  const unchanged = await readFile(preference, "utf8");
  const enabled = await runCli({ ...local, cwd: local.agentDir }, cli, "mode", "automatic", "--allow-project-tools");

  // Assert
  assert.match(status, /Tier: Quality/);
  assert.match(status, /After edits: Off/);
  assert.match(status, /^Automatic was switched to Manual at the same tier\. Re-enable it to opt in\.$/m);
  assert.match(status, /^To re-enable: \/verifier mode automatic --allow-project-tools$/m);
  assert.equal(unchanged, legacy);
  assert.match(enabled.stdout, /Verifier mode: automatic\nVerifier tier: quality/);
  assert.match(
    await verifierStatus(command, local.cwd),
    /After edits: Balanced plus high-cost and unlabeled model checks/,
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
