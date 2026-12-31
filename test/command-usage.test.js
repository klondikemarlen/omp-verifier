import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import createVerifierCommandUsage from "#root/omp-plugin/create-verifier-command-usage.js";

import verifierPlugin from "#root/omp-plugin/index.js";

const execute = promisify(execFile);
const cli = fileURLToPath(import.meta.resolve("#root/bin/omp-verifier.js"));
const usageModule = import.meta.resolve("#root/omp-plugin/create-verifier-command-usage.js");

async function usageFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-command-usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const verifierDir = join(agentDir, "verifier");
  await mkdir(verifierDir, { recursive: true, mode: 0o700 });
  return {
    root,
    agentDir,
    usageDir: join(verifierDir, "command-usage"),
  };
}

async function loadVerifierCommand(agentDir, cwd) {
  const commands = new Map();
  await verifierPlugin({
    pi: { getAgentDir: () => agentDir },
    setLabel() {},
    on() {},
    registerCommand(name, command) {
      commands.set(name, command);
    },
    registerMessageRenderer() {},
  });
  const command = commands.get("verifier");

  return {
    complete: command.getArgumentCompletions,
    async invoke(args, context = {}) {
      const notices = [];
      await command.handler(args, {
        cwd,
        hasUI: true,
        mode: "tui",
        ui: {
          notify(message) {
            notices.push(message);
          },
        },
        ...context,
      });
      return notices.at(-1);
    },
  };
}

function runCli(root, agentDir, ...args) {
  return execute(process.execPath, [cli, ...args], {
    cwd: root,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
    },
  });
}

test("when completing verifier commands, shows everyday actions and finds maintenance commands by prefix", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  const menu = command.complete("");

  // Assert
  assert.deepEqual(
    menu.map((item) => item.label),
    ["status", "run", "checks", "mode", "tier", "demo"],
  );
  for (const name of ["timings", "generation", "closeout"]) {
    assert.deepEqual(
      command.complete(name.slice(0, 3)).map((item) => item.label),
      [name],
    );
  }
});

test("when asking for tier help, explains the cumulative model capabilities", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);

  // Act
  const { stdout } = await runCli(root, agentDir, "tier", "--help");

  // Assert
  assert.match(stdout, /^budget: Applicable scripts and low-cost model checks \(@tiny\)$/m);
  assert.match(stdout, /^balanced: Budget plus medium-cost model checks \(@smol\)$/m);
  assert.match(stdout, /^quality: Balanced plus high-cost and unlabeled model checks \(@advisor\)$/m);
});

test("when asking for CLI mode help, explains that one Automatic opt-in enables tools and model calls", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);

  // Act
  const { stdout } = await runCli(root, agentDir, "mode", "--help");

  // Assert
  assert.match(
    stdout.replace(/\s+/g, " "),
    /--allow-project-tools enable Automatic project tools and model calls across this profile/,
  );
  assert.match(stdout, /^Model checks send bounded source evidence to configured model providers\.$/m);
  assert.match(stdout, /^Model calls may incur costs\.$/m);
  assert.doesNotMatch(stdout, /--allow-model-review/);
});

test("when asking for slash mode help, explains what the Automatic opt-in shares", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  const notice = await command.invoke("mode --help");

  // Assert
  assert.match(notice, /^Usage: mode \[manual\|automatic --allow-project-tools\]$/m);
  assert.match(notice, /^Model checks send bounded source evidence to configured model providers\.$/m);
  assert.match(notice, /^Model calls may incur costs\.$/m);
});

test("when trying to enable Automatic without the opt-in, explains the effects and leaves it off", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  const notice = await command.invoke("mode automatic");

  // Assert
  assert.match(notice, /^Automatic runs project tools in all eligible Git checkouts in this profile\.$/m);
  assert.match(notice, /^Model checks send bounded source evidence to configured model providers\.$/m);
  assert.match(notice, /^Model calls may incur costs\.$/m);
  assert.match(notice, /^To enable it, use mode automatic --allow-project-tools\.$/m);
  assert.match(await command.invoke("mode"), /^Verifier mode: manual$/m);
});

test("when using the retired model permission flag in the CLI, rejects the activation", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);

  // Act / Assert
  await assert.rejects(runCli(root, agentDir, "mode", "automatic", "--allow-project-tools", "--allow-model-review"), {
    code: 2,
    stderr: /unknown option.*--allow-model-review/i,
  });
  assert.match((await runCli(root, agentDir, "mode")).stdout, /^Verifier mode: manual$/m);
});

test("when using the retired model permission flag in OMP, rejects the activation", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  const notice = await command.invoke("mode automatic --allow-project-tools --allow-model-review");

  // Assert
  assert.match(notice, /^Usage: mode \[manual\|automatic --allow-project-tools\]$/m);
  assert.match(await command.invoke("mode"), /^Verifier mode: manual$/m);
});

test("when changing tier in OMP, the CLI reports that tier only in the same profile", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  await command.invoke("tier budget");

  // Assert
  assert.equal((await runCli(root, agentDir, "tier")).stdout, "Verifier tier: budget\n");
  assert.equal((await runCli(root, join(root, "other-agent"), "tier")).stdout, "Verifier tier: balanced\n");
});

test("when the requested tier is invalid, the command leaves the saved tier unchanged", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);
  await command.invoke("tier budget");

  // Act / Assert
  assert.match(await command.invoke("tier invalid"), /Usage:/);
  assert.match(await command.invoke("tier balanced quality"), /Usage:/);
  await assert.rejects(runCli(root, agentDir, "tier", "reset"), { code: 2, stderr: /Usage:/ });
  assert.match(await command.invoke("tier reset"), /Usage:/);
  assert.equal(await command.invoke("tier"), "Verifier tier: budget");
});

test("when completing a tier, suggests supported values matching the prefix", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  const allTiers = command.complete("tier ");
  const matchingTiers = command.complete("tier ba");

  // Assert
  assert.deepEqual(
    allTiers.map(({ value }) => value),
    ["tier budget", "tier balanced", "tier quality"],
  );
  assert.deepEqual(
    matchingTiers.map(({ value }) => value),
    ["tier balanced"],
  );
});

test("when the saved tier is invalid, choosing a supported tier replaces it", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const preferences = join(agentDir, "verifier", "preferences");
  await mkdir(preferences, { mode: 0o700 });
  await writeFile(join(preferences, "manual-tier.json"), JSON.stringify("invalid"));
  await assert.rejects(runCli(root, agentDir, "tier"), { code: 2, stderr: /Invalid saved verifier tier/ });

  // Act
  await runCli(root, agentDir, "tier", "quality");

  // Assert
  assert.equal((await runCli(root, agentDir, "tier")).stdout, "Verifier tier: quality\n");
});

test("when changing mode, preserves usage counts from before the mode command", async (t) => {
  // Arrange
  const { root, agentDir, usageDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);
  await mkdir(usageDir, { mode: 0o700 });
  await writeFile(
    join(usageDir, "counts.json"),
    JSON.stringify({
      version: 1,
      startedAt: 1_700_000_000_000,
      counts: {
        "implicit-status": 0,
        status: 0,
        checks: 2,
        uninstall: 1,
        waive: 1,
        verify: 3,
        tier: 1,
        timings: 0,
        demo: 0,
        generation: 0,
        closeout: 0,
      },
    }),
    { mode: 0o600 },
  );

  // Act
  await command.invoke("mode manual");
  const output = await command.invoke("status --usage");

  // Assert
  assert.match(output, /^checks: 2$/m);
  assert.match(output, /^tier: 1$/m);
  assert.match(output, /^mode: 1$/m);
  assert.match(output, /^run: 3$/m);
  assert.doesNotMatch(output, /^verify:/m);
  assert.doesNotMatch(output, /^(uninstall|waive):/m);
});

test("when status is submitted across projects, reports explicit and implicit invocations separately", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const secondProject = join(root, "other-project");
  await mkdir(secondProject);
  const command = await loadVerifierCommand(agentDir, root);
  const [selection] = command.complete("sta");
  let clock = 1_700_000_000_000;
  t.mock.method(Date, "now", () => clock);
  await command.invoke("   ");
  await command.invoke("status");
  await command.invoke(selection.value, { cwd: secondProject });
  clock += 60_000;

  // Act
  const output = await command.invoke("status --usage", { cwd: secondProject });

  // Assert
  assert.equal(
    output,
    [
      "Verifier command usage",
      "Observation period: 2023-11-14T22:13:20.000Z to 2023-11-14T22:14:20.000Z",
      "Recorded invocations across projects in this OMP profile (not outcomes).",
      "",
      "Bare /verifier (implicit status): 1",
      "status: 3",
      "run: 0",
      "checks: 0",
      "mode: 0",
      "tier: 0",
      "timings: 0",
      "demo: 0",
      "cancel: 0",
      "expand: 0",
      "generation: 0",
      "closeout: 0",
      "",
      "0 = not observed in this period. Status includes uses of this report.",
    ].join("\n"),
  );
});

test("when the completion menu is previewed without submission, leaves usage observation unstarted", async (t) => {
  // Arrange
  const { root, agentDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  command.complete("");
  command.complete("ver");
  const output = await command.invoke("status --usage", { hasUI: false, mode: "print" });

  // Assert
  assert.equal(
    output,
    "Verifier command usage\nObservation has not begun; no interactive invocations have been recorded.",
  );
});

test("when an unknown subcommand is submitted, does not create usage storage", async (t) => {
  // Arrange
  const { root, agentDir, usageDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  await command.invoke("not-a-verifier-subcommand");

  // Assert
  await assert.rejects(stat(usageDir), {
    code: "ENOENT",
  });
});

test("when status is invoked without an interactive UI, does not create usage storage", async (t) => {
  // Arrange
  const { root, agentDir, usageDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);

  // Act
  await command.invoke("status", { hasUI: false, mode: "print" });

  // Assert
  await assert.rejects(stat(usageDir), {
    code: "ENOENT",
  });
});

test("when checks are listed through the direct CLI, does not create usage storage", async (t) => {
  // Arrange
  const { root, agentDir, usageDir } = await usageFixture(t);

  // Act
  await runCli(root, agentDir, "checks");

  // Assert
  await assert.rejects(stat(usageDir), {
    code: "ENOENT",
  });
});

test("when a recognized invocation carries raw arguments, persists only the fixed aggregate fields", async (t) => {
  // Arrange
  const { root, agentDir, usageDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);
  t.mock.method(Date, "now", () => 1_700_000_000_000);

  // Act
  await command.invoke("checks private-argument");
  await command.invoke("status 3b3b0d97-28f5-4f53-9ff4-01a9558f2ea4");

  // Assert
  const snapshot = JSON.parse(await readFile(join(usageDir, "counts.json"), "utf8"));
  assert.deepEqual(snapshot, {
    version: 1,
    startedAt: 1_700_000_000_000,
    counts: {
      "implicit-status": 0,
      status: 1,
      checks: 1,
      run: 0,
      tier: 0,
      mode: 0,
      timings: 0,
      demo: 0,
      cancel: 0,
      expand: 0,
      generation: 0,
      closeout: 0,
    },
  });
});

test("when multiple processes share a profile, preserves every increment", async (t) => {
  // Arrange
  const { agentDir, usageDir } = await usageFixture(t);
  const writeInProcess = `
    import createVerifierCommandUsage from ${JSON.stringify(usageModule)};
    const usage = createVerifierCommandUsage(["status"]);
    for (let count = 0; count < 8; count++) {
      await usage.record(process.argv[1], "status");
    }
  `;

  // Act
  await Promise.all(
    Array.from({ length: 4 }, () =>
      execute(process.execPath, ["--input-type=module", "--eval", writeInProcess, agentDir]),
    ),
  );

  // Assert
  const snapshot = JSON.parse(await readFile(join(usageDir, "counts.json"), "utf8"));
  assert.deepEqual(snapshot.counts, {
    "implicit-status": 0,
    status: 32,
  });
});

test("when a write leaves a staging file behind, increments the last committed aggregate", async (t) => {
  // Arrange
  const { agentDir, usageDir } = await usageFixture(t);
  const commandUsage = createVerifierCommandUsage(["status"]);
  const path = join(usageDir, "counts.json");
  const committedSnapshot = {
    version: 1,
    startedAt: 1_700_000_000_000,
    counts: {
      "implicit-status": 0,
      status: 1,
    },
  };
  await mkdir(usageDir, { mode: 0o700 });
  await writeFile(path, JSON.stringify(committedSnapshot), { mode: 0o600 });
  await writeFile(`${path}.next`, "incomplete write", { mode: 0o600 });

  // Act
  await commandUsage.record(agentDir, "status");

  // Assert
  const snapshot = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(snapshot, {
    version: 1,
    startedAt: 1_700_000_000_000,
    counts: {
      "implicit-status": 0,
      status: 2,
    },
  });
});

test("when recovering from an incomplete write, leaves no staged history behind", async (t) => {
  // Arrange
  const { agentDir, usageDir } = await usageFixture(t);
  const commandUsage = createVerifierCommandUsage(["status"]);
  await mkdir(usageDir, { mode: 0o700 });
  await writeFile(join(usageDir, "counts.json.next"), "incomplete first write", { mode: 0o600 });

  // Act
  await commandUsage.record(agentDir, "status");

  // Assert
  assert.deepEqual((await readdir(usageDir)).sort(), ["counts.json", "lock"]);
});

test("when usage storage is unreadable, still reports the normal verifier status", async (t) => {
  // Arrange
  const { root, agentDir, usageDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);
  await mkdir(usageDir, { mode: 0o700 });
  await writeFile(join(usageDir, "counts.json"), "invalid aggregate", { mode: 0o600 });

  // Act
  const status = await command.invoke("status");

  // Assert
  assert.match(status, /Details: \/verifier status --details/);
});

test("when stored counts are unreadable, reports unavailable rather than zero", async (t) => {
  // Arrange
  const { root, agentDir, usageDir } = await usageFixture(t);
  const command = await loadVerifierCommand(agentDir, root);
  await mkdir(usageDir, { mode: 0o700 });
  await writeFile(join(usageDir, "counts.json"), "invalid aggregate", { mode: 0o600 });

  // Act
  const output = await command.invoke("status --usage");

  // Assert
  assert.equal(output, "Verifier command usage\nLocal usage counts are unavailable.");
});

test("when the aggregate is unreadable, preserves the original data", async (t) => {
  // Arrange
  const { agentDir, usageDir } = await usageFixture(t);
  const commandUsage = createVerifierCommandUsage(["status"]);
  const countsPath = join(usageDir, "counts.json");
  await mkdir(usageDir, { mode: 0o700 });
  await writeFile(countsPath, "invalid aggregate", { mode: 0o600 });

  // Act
  await commandUsage.record(agentDir, "status");

  // Assert
  assert.equal(await readFile(countsPath, "utf8"), "invalid aggregate");
});

test("when the agent directory is inside a checkout, does not create usage storage", async (t) => {
  // Arrange
  const { root, agentDir, usageDir } = await usageFixture(t);
  await mkdir(join(root, ".git"));
  const commandUsage = createVerifierCommandUsage(["status"]);

  // Act
  await commandUsage.record(agentDir, "status");

  // Assert
  await assert.rejects(stat(usageDir), {
    code: "ENOENT",
  });
});
