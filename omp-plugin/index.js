import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  automaticBudgetCheckout,
  registerAutomaticBudget,
  supportsAutomaticChecks,
} from "#root/omp-plugin/automatic-budget.js";
import createVerifierCommandUsage from "#root/omp-plugin/create-verifier-command-usage.js";
import { formatSemanticDiagnostics } from "#root/omp-plugin/format-semantic-diagnostics.js";
import { collectGlobalVerifierStatus, installGlobalVerifier } from "#root/omp-plugin/global-verifier.js";
import { completeSlashRunArguments, splitSlashRunArguments } from "#root/omp-plugin/manual-run-arguments.js";
import { manualTierCommand, manualTiers } from "#root/omp-plugin/manual-tier.js";
import { formatVerificationResults } from "#root/omp-plugin/reporters.js";
import { registerAutomaticReport } from "#root/omp-plugin/show-automatic-report.js";
import {
  registerVerifierStatusReport,
  showVerifierStatusReport,
} from "#root/omp-plugin/show-verifier-status-report.js";
import {
  formatSlashChecks,
  formatSlashCloseoutReceipt,
  formatSlashGeneration,
  formatSlashTimings,
  formatVerifierStatus,
} from "#root/omp-plugin/slash-command-reports.js";
import { discoverVerificationChecks } from "#root/omp-plugin/verification-catalog.js";
import {
  automaticTiers,
  modelReviewConsent,
  projectToolsConsent,
  verifierModeCommand,
  verifierModes,
} from "#root/omp-plugin/verifier-mode.js";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";

const STATUS_USAGE = "/verifier status [<request>|--details|--usage]";
const SUBCOMMANDS = [
  { name: "status", description: "Show what verification applies here" },
  { name: "run", description: "Verify draft changes, a commit, or one file" },
  { name: "checks", description: "List available checks" },
  { name: "mode", description: "Choose when verification runs" },
  { name: "tier", description: "Choose how much manual verification runs" },
  {
    name: "timings",
    description: "Show recent durations, or explain review waits for a run ID or full commit SHA",
    advanced: true,
  },
  { name: "demo", description: "Preview sample verifier findings without running checks" },
  {
    name: "generation",
    description: "Prepare, activate, inspect, or collect verifier artifacts",
    advanced: true,
  },
  {
    name: "closeout",
    description: "Capture or verify declared final resource dispositions",
    advanced: true,
  },
];
const preferenceValues = {
  tier: manualTiers,
  mode: verifierModes,
};
const commandUsage = createVerifierCommandUsage(SUBCOMMANDS.map((command) => command.name));
const execute = promisify(execFile);
const bundledCli = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));

function executeRuntimeCommand(agentDir, cwd, args, packageDirectory) {
  const entry = packageDirectory ? bundledCli : runtimePaths(agentDir).launcher;
  return execute("node", [entry, ...args], {
    cwd,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDir,
      ...(packageDirectory && { OMP_VERIFIER_PACKAGE_DIRECTORY: packageDirectory }),
    },
    timeout: 600_000,
    maxBuffer: 1_000_000,
  });
}

async function runtimeCommand(agentDir, cwd, args, packageDirectory) {
  try {
    const { stdout } = await executeRuntimeCommand(agentDir, cwd, args, packageDirectory);
    return { output: stdout.trimEnd(), level: "info", hasResult: true };
  } catch (error) {
    if (args[0] === "run" && ["SIGINT", "SIGTERM"].includes(error.signal)) {
      return {
        output: `Verification interrupted by ${error.signal}.\nNext: Rerun the same /verifier run command.`,
        level: "warning",
      };
    }
    if (error.stdout) {
      return {
        output: error.stdout.trimEnd(),
        level: "warning",
        hasResult: error.code === 1,
      };
    }

    return {
      output: `Verifier ${args[0]} could not complete.\n${error.stderr?.trimEnd() || error.message}`,
      level: "error",
    };
  }
}

function notifyRuntimeReport(ctx, result, format) {
  if (!format || !result.hasResult) {
    return ctx.ui.notify(result.output, result.level);
  }

  let report;
  try {
    report = format(JSON.parse(result.output));
  } catch {
    return ctx.ui.notify("Verifier returned an unreadable report. Retry in a fresh OMP session.", "error");
  }
  return ctx.ui.notify(report, result.level);
}

function formatRetainedDiagnosticsOutput(output) {
  // Older generations returned JSON even when asked for text.
  if (!output.startsWith("{")) return output;

  let diagnostics;
  try {
    diagnostics = JSON.parse(output);
  } catch {
    return output;
  }
  return formatSemanticDiagnostics(diagnostics);
}

function verificationReport(output, args) {
  if (output) {
    return output;
  }
  if (args.includes("--failures-only")) {
    return "No results matched the failure-only filter. This is not proof of PASS.";
  }

  return "No verification checks applied. No verdict was recorded.";
}

async function runVerification(input, cwd, agentDir, ctx) {
  let args;
  try {
    args = splitSlashRunArguments(input);
  } catch (error) {
    return ctx.ui.notify(`${error.message}. Quote the full file path and retry.`, "error");
  }

  const separator = args.indexOf("--");
  const optionEnd = separator === -1 ? args.length : separator;
  args.splice(optionEnd, 0, "--reporter", "text");
  const result = await runtimeCommand(agentDir, cwd, ["run", ...args], ctx.verificationPackageDirectory);
  const output = result.output.replace(/^Usage: omp-verifier run\b/m, "Usage: /verifier run");
  return ctx.ui.notify(verificationReport(output, args), result.level);
}

async function showDemo(ctx) {
  if (!ctx.hasUI || ctx.mode === "rpc") {
    return ctx.ui.notify(
      "Verifier preview unavailable.\nOpen an interactive OMP terminal to run /verifier demo.",
      "warning",
    );
  }

  let ui;
  try {
    ui = await import("@oh-my-pi/pi-tui");
  } catch (error) {
    return ctx.ui.notify(`Verifier preview unavailable: ${error.message}\nUse OMP 19.4 or later.`, "warning");
  }

  const { jsx, signal } = ui;
  if (typeof jsx !== "function" || typeof signal !== "function") {
    return ctx.ui.notify("Verifier preview unavailable.\nUse OMP 19.4 or later.", "warning");
  }

  const samples = [
    {
      id: "demo:fail",
      status: "FAIL",
      summary: "Sample check found a violation.",
      evidence: "Sample: an unused variable was found in example.js.",
      nextCheck: "Example action: remove the unused variable and rerun the check.",
    },
    {
      id: "demo:blocked",
      status: "BLOCKED",
      summary: "Sample check could not run.",
      evidence: "Sample: a required development dependency was unavailable.",
      nextCheck: "Example action: restore the documented dependencies and retry.",
    },
  ];
  return ctx.ui.custom((_host, _theme, _keybindings, done) => {
    const sampleIndex = signal(0);

    function handleKey(key) {
      if (key.kind === "release") {
        return false;
      }

      switch (key.id) {
        case "escape":
        case "enter":
        case "ctrl+c":
          done(undefined);
          return true;
        case "tab":
          sampleIndex.set((sampleIndex() + 1) % samples.length);
          return true;
        default:
          return false;
      }
    }

    const title = jsx("text", {
      spans: () => [
        {
          t: `Verifier demo — sample ${sampleIndex() + 1}/${samples.length}: ${samples[sampleIndex()].status}`,
          s: "strong",
        },
      ],
      wrap: "word",
    });
    const controls = jsx("text", {
      spans: [
        { t: "Controls  ", s: "strong" },
        { t: "[Tab]", s: "accent strong" },
        { t: " Next sample    " },
        { t: "[Esc] / [Enter]", s: "accent strong" },
        { t: " Close" },
      ],
      wrap: "word",
    });
    const finding = jsx("text", {
      text: () => `SAMPLE — not a project finding\n${formatVerificationResults([samples[sampleIndex()]])}`,
      wrap: "word",
    });
    const notice = jsx("text", {
      text: "PASS is normally silent, not proof of success.\nPreview only: no checks run, advice sent, or verdicts recorded.",
      wrap: "word",
    });

    return jsx("card", {
      tone: () => (samples[sampleIndex()].status === "FAIL" ? "error" : "warning"),
      onKey: handleKey,
      children: [title, controls, finding, notice],
    });
  });
}

function completeSubcommands(argumentPrefix, commands) {
  if (/^run\s/.test(argumentPrefix)) {
    return completeSlashRunArguments(argumentPrefix.slice("run".length));
  }

  const modelConsent = argumentPrefix.match(/^mode\s+automatic\s+--allow-project-tools\s+--tier\s+balanced\s+(\S*)$/);
  if (modelConsent) {
    return modelReviewConsent.startsWith(modelConsent[1])
      ? [
          {
            value: `mode automatic ${projectToolsConsent} --tier balanced ${modelReviewConsent}`,
            label: modelReviewConsent,
          },
        ]
      : [];
  }

  const automaticTier = argumentPrefix.match(/^mode\s+automatic\s+--allow-project-tools\s+--tier\s+(\S*)$/);
  if (automaticTier) {
    return automaticTiers
      .filter((tier) => tier.startsWith(automaticTier[1]))
      .map((tier) => ({ value: `mode automatic ${projectToolsConsent} --tier ${tier}`, label: tier }));
  }

  const tierOption = argumentPrefix.match(/^mode\s+automatic\s+--allow-project-tools\s+(\S*)$/);
  if (tierOption) {
    return "--tier".startsWith(tierOption[1])
      ? [{ value: `mode automatic ${projectToolsConsent} --tier `, label: "--tier" }]
      : [];
  }

  const consentOption = argumentPrefix.match(/^mode\s+automatic\s+(\S*)$/);
  if (consentOption) {
    return projectToolsConsent.startsWith(consentOption[1])
      ? [{ value: `mode automatic ${projectToolsConsent}`, label: projectToolsConsent }]
      : [];
  }

  const preferenceOption = argumentPrefix.match(/^(tier|mode)\s+(\S*)$/);
  if (preferenceOption) {
    const [, command, optionPrefix] = preferenceOption;
    return preferenceValues[command]
      .filter((value) => value.startsWith(optionPrefix))
      .map((value) => ({ value: `${command} ${value}`, label: value }));
  }

  const statusOption = argumentPrefix.match(/^status\s+(\S*)$/);
  if (statusOption) {
    const options = [
      { value: "status --details", label: "--details", description: "Show generation IDs and local paths" },
      { value: "status --usage", label: "--usage", description: "Show recorded command counts" },
    ];
    return options.filter((option) => option.label.startsWith(statusOption[1]));
  }

  if (argumentPrefix.includes(" ")) return null;

  return commands
    .filter((command) => (argumentPrefix || !command.advanced) && command.name.startsWith(argumentPrefix.toLowerCase()))
    .map((command) => ({ value: `${command.name} `, label: command.name, description: command.description }));
}

export default async function verifierPlugin(pi) {
  if (process.env.OMP_VERIFIER_ONE_SHOT_REQUEST) return;

  pi.setLabel("Verifier");
  await registerVerifierStatusReport(pi);
  await registerAutomaticReport(pi);
  const profileDir = pi.pi.getAgentDir();
  await installGlobalVerifier({ agentDir: profileDir });
  registerAutomaticBudget(pi, profileDir);

  const commandUsageSyntax = `/verifier [${SUBCOMMANDS.filter((command) => !command.advanced)
    .map((command) => command.name)
    .join("|")}]`;
  pi.registerCommand("verifier", {
    description: "Show what verification applies here or run checks now",
    getArgumentCompletions: (prefix) => completeSubcommands(prefix, SUBCOMMANDS),
    handler: async (args, ctx) => {
      const [, submittedAction, actionArguments = ""] = args.match(/^\s*(\S+)([\s\S]*)$/) ?? [];
      const action = submittedAction ?? "status";
      const cwd = ctx.cwd || process.cwd();
      const agentDir = ctx.agentDir || pi.pi.getAgentDir();
      let invocationRecorded;
      if (ctx.hasUI) {
        invocationRecorded = await commandUsage.record(agentDir, submittedAction);
      }

      if (action === "run") {
        return runVerification(actionArguments, cwd, agentDir, ctx);
      }

      const rest = actionArguments.trim().split(/\s+/).filter(Boolean);
      if (action === "status" && rest.length === 1 && rest[0] === "--usage") {
        const report = await commandUsage.report(agentDir, { invocationRecorded });
        return showVerifierStatusReport(pi, ctx, report);
      }

      if (action === "status") {
        const details = rest.length === 1 && rest[0] === "--details";
        if (rest.length && !rest[0].startsWith("-")) {
          const request = actionArguments.trim();
          const result = await runtimeCommand(agentDir, cwd, ["diagnostics", request, "--reporter", "text"]);
          return ctx.ui.notify(formatRetainedDiagnosticsOutput(result.output), result.level);
        }

        if (rest.length && !details) {
          return ctx.ui.notify(`Usage: ${STATUS_USAGE}`, "error");
        }

        try {
          const status = await collectGlobalVerifierStatus({ agentDir });
          let automaticChecks = "off";
          if (status.mode === "automatic") {
            if (!supportsAutomaticChecks(ctx)) {
              automaticChecks = "unsupported-session";
            } else {
              try {
                automaticChecks = (await automaticBudgetCheckout(cwd)) ? "enabled" : "no-checkout";
              } catch {
                automaticChecks = "unresolved";
              }
            }
          }
          return showVerifierStatusReport(pi, ctx, formatVerifierStatus(status, { details, automaticChecks }));
        } catch (error) {
          return ctx.ui.notify(
            `Verifier setup could not be read.\n${error.message}\nNext: Check access to the profile's Verifier settings and setup, then retry.`,
            "error",
          );
        }
      }

      if (action === "tier") {
        try {
          return ctx.ui.notify(await manualTierCommand(rest, agentDir), "info");
        } catch (error) {
          return ctx.ui.notify(error.message, "error");
        }
      }

      if (action === "mode") {
        try {
          return ctx.ui.notify(await verifierModeCommand(rest, agentDir), "info");
        } catch (error) {
          return ctx.ui.notify(error.message, "error");
        }
      }

      if (action === "checks" && rest.length === 0) {
        if (ctx.verificationPackageDirectory) {
          const inventory = await discoverVerificationChecks({
            packageDirectory: ctx.verificationPackageDirectory,
          });
          return ctx.ui.notify(formatSlashChecks(inventory), "info");
        }

        const result = await runtimeCommand(agentDir, cwd, ["checks", "--reporter", "json"]);
        return notifyRuntimeReport(ctx, result, formatSlashChecks);
      }

      if (action === "timings" && rest.length === 1) {
        const result = await runtimeCommand(agentDir, cwd, ["timings", `--explain=${rest[0]}`, "--reporter", "text"]);
        return notifyRuntimeReport(ctx, result);
      }

      if (action === "timings" && rest.length === 0) {
        const result = await runtimeCommand(agentDir, cwd, ["timings", "--reporter", "json"]);
        return notifyRuntimeReport(ctx, result, (runs) => formatSlashTimings(runs, runtimePaths(agentDir).launcher));
      }

      if (action === "demo" && rest.length === 0) {
        return showDemo(ctx);
      }

      if (action === "generation") {
        const result = await runtimeCommand(agentDir, cwd, ["generation", ...rest]);
        if (rest.includes("--help") || rest.includes("-h")) {
          return notifyRuntimeReport(ctx, result);
        }
        return notifyRuntimeReport(ctx, result, (output) => formatSlashGeneration(rest[0], output));
      }

      if (action === "closeout") {
        if (rest[0] === "prepare" && !rest.includes("--help") && !rest.includes("-h")) {
          const result = await runtimeCommand(agentDir, cwd, ["closeout", ...rest, "--reporter", "json"]);
          return notifyRuntimeReport(ctx, result, (output) => {
            if (output.status === "PREPARED") {
              return formatSlashCloseoutReceipt(output);
            }
            return formatVerificationResults(output);
          });
        }

        const result = await runtimeCommand(agentDir, cwd, ["closeout", ...rest, "--reporter", "text"]);
        return ctx.ui.notify(verificationReport(result.output, rest), result.level);
      }

      return ctx.ui.notify(
        `Usage: ${commandUsageSyntax}\nType /verifier followed by a space to see available commands.`,
        "error",
      );
    },
  });
}
