import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { COLLECTION_PROGRESS_PREFIX } from "#root/bin/collection-progress.js";
import {
  automaticBudgetCheckout,
  registerAutomaticBudget,
  supportsAutomaticChecks,
} from "#root/omp-plugin/automatic-budget.js";
import createVerifierCommandUsage from "#root/omp-plugin/create-verifier-command-usage.js";
import { formatSemanticDiagnostics } from "#root/omp-plugin/format-semantic-diagnostics.js";
import { collectGlobalVerifierStatus, installGlobalVerifier } from "#root/omp-plugin/global-verifier.js";
import {
  completeSlashRunArguments,
  isCollectionRun,
  splitSlashRunArguments,
} from "#root/omp-plugin/manual-run-arguments.js";
import {
  formatAutomaticEditReport,
  formatOnDemandReport,
  formatVerificationResults,
} from "#root/omp-plugin/reporters.js";
import { registerReportRenderers, reportSpans } from "#root/omp-plugin/show-automatic-report.js";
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
  automaticActivation,
  automaticActivationDescription,
  automaticTierDescriptions,
  projectToolsConsent,
  verifierModeCommand,
  verifierModes,
  verifierTierCommand,
  verifierTiers,
} from "#root/omp-plugin/verifier-mode.js";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";

const STATUS_USAGE = "/verifier status [<request>|--details|--usage]";
const RUN_WIDGET = "verifier-run-progress";
const SUBCOMMANDS = [
  { name: "status", description: "Show what verification applies here" },
  { name: "run", description: "Verify draft changes, a commit, a file, a directory, or the repository (--repo)" },
  { name: "checks", description: "List available checks" },
  { name: "mode", description: "Choose when verification runs" },
  { name: "tier", description: "Choose how much verification runs" },
  {
    name: "timings",
    description: "Show recent durations, or explain review waits for a run ID or full commit SHA",
    advanced: true,
  },
  { name: "demo", description: "Preview automatic and on-demand reports without running checks" },
  { name: "expand", description: "Approve one increase using the code in a blocked automatic report", advanced: true },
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
  tier: verifierTiers,
  mode: verifierModes,
};
const commandUsage = createVerifierCommandUsage(SUBCOMMANDS.map((command) => command.name));
const execute = promisify(execFile);
const bundledCli = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));

async function executeRuntimeCommand(agentDir, cwd, args, packageDirectory, onProgress) {
  const entry = packageDirectory ? bundledCli : runtimePaths(agentDir).launcher;
  const isRun = args[0] === "run";
  const collection = isRun && (await isCollectionRun(cwd, args.slice(1)));
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    ...(isRun && { OMP_VERIFIER_NATIVE_REPORT: "1" }),
    ...(packageDirectory && { OMP_VERIFIER_PACKAGE_DIRECTORY: packageDirectory }),
  };
  if (collection) return executeCollection([entry, ...args], cwd, env, onProgress);
  return execute("node", [entry, ...args], { cwd, env, timeout: 600_000, maxBuffer: 1_000_000 });
}

async function executeCollection(args, cwd, env, onProgress) {
  if (onProgress) env.OMP_VERIFIER_COLLECTION_PROGRESS = "1";
  const child = spawn("node", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const maxReportBytes = 16 * 1024 * 1024;
  let bytes = 0;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes <= maxReportBytes) stdout += chunk;
  });

  // Consume widget snapshots immediately. Only diagnostics belong in captured stderr.
  createInterface({ input: child.stderr }).on("line", (line) => {
    if (!line.startsWith(COLLECTION_PROGRESS_PREFIX)) {
      if (stderr.length < 64_000) stderr += `${line.slice(0, 64_000 - stderr.length)}\n`;
      return;
    }
    let lines;
    try {
      lines = JSON.parse(line.slice(COLLECTION_PROGRESS_PREFIX.length));
    } catch {
      return;
    }
    if (Array.isArray(lines) && lines.every((value) => typeof value === "string")) onProgress?.(lines);
  });

  const [code, signal] = await once(child, "close");
  if (signal) throw Object.assign(new Error(`Verification stopped by ${signal}`), { signal });
  if (bytes > maxReportBytes) throw new Error("Report exceeds 16 MiB. Rerun in the CLI for the complete report.");
  if (code !== 0) throw Object.assign(new Error(`Verification exited with code ${code}`), { code, stdout, stderr });
  return { stdout };
}

async function runtimeCommand(agentDir, cwd, args, packageDirectory, onProgress) {
  try {
    const { stdout } = await executeRuntimeCommand(agentDir, cwd, args, packageDirectory, onProgress);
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

async function runVerification(input, cwd, agentDir, ctx, pi) {
  let args;
  try {
    args = splitSlashRunArguments(input);
  } catch (error) {
    return ctx.ui.notify(`${error.message}. Quote the full file path and retry.`, "error");
  }

  const separator = args.indexOf("--");
  const optionEnd = separator === -1 ? args.length : separator;
  args.splice(optionEnd, 0, "--reporter", "text");
  let showProgress;
  let widgetVisible = false;
  if (ctx.hasUI && ctx.mode !== "rpc" && ctx.ui.setWidget) {
    showProgress = (lines) => {
      widgetVisible = lines.length > 0;
      ctx.ui.setWidget(RUN_WIDGET, widgetVisible ? lines : undefined);
    };
  }

  let result;
  try {
    result = await runtimeCommand(agentDir, cwd, ["run", ...args], ctx.verificationPackageDirectory, showProgress);
  } finally {
    if (widgetVisible) showProgress([]);
  }
  // Help, inline review pages and older pinned runtimes return plain text.
  if (result.hasResult && result.output.startsWith("{")) {
    const { text, styles } = JSON.parse(result.output);
    if (!ctx.hasUI || !pi.sendMessage) return ctx.ui.notify(text, result.level);
    return pi.sendMessage(
      {
        customType: "verifier-run",
        content: text,
        details: { previewStyles: styles },
        display: true,
        attribution: "user",
      },
      { triggerTurn: false },
    );
  }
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

  const results = [
    {
      id: "verifier:project-lint",
      label: "Project lint",
      status: "PASS",
      summary: "No lint errors.",
    },
    {
      id: "marlens-rules:test-alignment",
      label: "Test alignment",
      status: "FAIL",
      summary: "Test structure needs attention.",
      evidence: "test/project-format.test.js:41: Rename the test and add Arrange, Act, Assert comments.",
      scope: {
        changedPaths: ["test/project-format.test.js"],
        mode: "file",
        attribution: "whole file",
        repositoryRoot: "example",
      },
    },
    {
      id: "verifier:project-format",
      label: "Project formatting",
      status: "BLOCKED",
      summary: "Prettier is missing.",
      nextCheck: "Restore project dependencies.",
    },
  ];
  const options = { tier: "balanced", durationMs: 1240 };
  const labels = new Map(results.map(({ id, label }) => [id, label]));
  const samples = [
    { name: "Automatic", report: formatAutomaticEditReport(results, options) },
    { name: "On demand", report: formatOnDemandReport(results, { ...options, labels }) },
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
          t: `Verifier demo · ${samples[sampleIndex()].name} · Sample only — no checks run`,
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
      spans: () => {
        const { text, styles } = samples[sampleIndex()].report;
        return reportSpans(text, styles);
      },
      wrap: "word",
    });

    return jsx("card", {
      onKey: handleKey,
      children: [title, controls, finding],
    });
  });
}

function completeSubcommands(argumentPrefix, commands) {
  if (/^run\s/.test(argumentPrefix)) {
    return completeSlashRunArguments(argumentPrefix.slice("run".length));
  }

  if (/^mode\s+automatic\s/.test(argumentPrefix)) {
    const option = argumentPrefix.match(/^mode\s+automatic\s+(\S*)$/);
    if (!option || !projectToolsConsent.startsWith(option[1])) return [];

    return [
      {
        value: automaticActivation,
        label: projectToolsConsent,
        description: automaticActivationDescription,
      },
    ];
  }

  const preferenceOption = argumentPrefix.match(/^(tier|mode)\s+(\S*)$/);
  if (preferenceOption) {
    const [, command, optionPrefix] = preferenceOption;
    return preferenceValues[command]
      .filter((value) => value.startsWith(optionPrefix))
      .map((value) => {
        const item = { value: `${command} ${value}`, label: value };
        if (command === "tier") item.description = automaticTierDescriptions[value];
        else if (value === "automatic") item.description = automaticActivationDescription;
        return item;
      });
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
  await registerReportRenderers(pi);
  const profileDir = pi.pi.getAgentDir();
  await installGlobalVerifier({ agentDir: profileDir });
  const expand = registerAutomaticBudget(pi, profileDir);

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
        return runVerification(actionArguments, cwd, agentDir, ctx, pi);
      }

      const rest = actionArguments.trim().split(/\s+/).filter(Boolean);
      if (action === "expand") {
        if (rest.length !== 1) return ctx.ui.notify("Usage: /verifier expand <code from blocked report>", "warning");
        try {
          return ctx.ui.notify(await expand(rest[0], ctx), "info");
        } catch (error) {
          return ctx.ui.notify(error.message, "error");
        }
      }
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
          return ctx.ui.notify(await verifierTierCommand(rest, agentDir), "info");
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
