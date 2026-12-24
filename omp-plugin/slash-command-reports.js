import { formatRunTimings, formatVerificationResults } from "#root/omp-plugin/reporters.js";
import {
  automaticActivation,
  automaticActivationDisclosure,
  automaticReactivationNotice,
  automaticTierDescriptions,
} from "#root/omp-plugin/verifier-mode.js";
import packageManifest from "../package.json" with { type: "json" };

export function formatVerifierStatus(status, { automaticChecks, details = false }) {
  const { mode, tier, settingsError, generation, requiresAutomaticReactivation } = status;
  const lines = [
    `Mode: ${settingLabel(mode)}`,
    `Tier: ${settingLabel(tier)}`,
    `After edits: ${afterEditsLabel(automaticChecks, tier)}`,
    "Run now: /verifier run",
    `Model review: ${modelReviewLabel(mode, automaticChecks)}`,
  ];

  if (settingsError) {
    lines.push("Saved settings unreadable. Try /verifier mode manual or /verifier tier balanced.");
  } else if (requiresAutomaticReactivation) {
    lines.push(
      automaticReactivationNotice,
      ...automaticActivationDisclosure,
      `To re-enable: /verifier ${automaticActivation}`,
    );
  } else if (mode === "automatic") {
    lines.push(...automaticActivationDisclosure);
  }
  if (!generation.value) lines.push("Verification runtime unavailable. See /verifier generation status.");

  if (!details) {
    lines.push("Details: /verifier status --details");
    return { title: "Verifier status", lines };
  }

  lines.push(`Loaded plugin: ${packageManifest.version}`);
  if (settingsError) {
    lines.push(`Settings error details: ${settingsError.message}`);
  }
  if (generation.value) {
    lines.push(...generationIdentity(generation.value));
  } else {
    lines.push(`Generation error: ${generation.error}`);
  }

  return { title: "Verifier status details", lines };
}

function settingLabel(value) {
  if (!value) return "Unavailable";

  return value[0].toUpperCase() + value.slice(1);
}

function afterEditsLabel(automaticChecks, tier) {
  switch (automaticChecks) {
    case "enabled":
      return automaticTierDescriptions[tier];
    case "unsupported-session":
      return "Off here (needs an interactive OMP session)";
    case "no-checkout":
      return "Off here (needs a Git checkout)";
    case "unresolved":
      return "Unavailable here (could not resolve the Git checkout)";
    default:
      return "Off";
  }
}

function modelReviewLabel(mode, automaticChecks) {
  if (mode !== "automatic") return "On demand only";
  if (automaticChecks !== "enabled") return "Automatic allowed · on demand here";

  return "After edits";
}

export function formatSlashChecks({ checks, blockedResults }) {
  const lines = [];
  if (checks.length === 0) {
    lines.push("No usable verification checks found.");
  } else {
    lines.push(`Installed verification checks: ${checks.length}`);
  }
  if (blockedResults.length > 0) {
    lines.push(`Discovery blockers: ${blockedResults.length}`, formatVerificationResults(blockedResults));
  }

  for (const check of checks) {
    const mode = check.mode === "agentic" ? " [agentic]" : "";
    lines.push(`${check.id}${mode} — ${check.label}: ${check.description}`);
  }

  if (checks.length > 0) {
    lines.push("Run checks: /verifier run");
  } else if (blockedResults.length === 0) {
    lines.push("Next: Install a plugin that declares verification checks.");
  }
  return lines.join("\n");
}

export function formatSlashTimings(runs, launcher) {
  if (runs.length === 0) {
    return "No recorded verification runs in this working directory.\nRun checks: /verifier run";
  }

  return `Recent verification runs in this directory: ${runs.length}\n\n${formatRunTimings(runs, launcher)}`;
}

export function formatSlashGeneration(action, result) {
  if (action === "collect") {
    const retained = Object.entries(result.retained)
      .filter(([, count]) => count)
      .map(([reason, count]) => `${reason}: ${count}`);
    return [
      `Expired reviews: ${result.expired} (${result.payloadBytes} bytes of requests and history)`,
      `Retained: ${retained.join(", ")}`,
      ...(result.stagingError ? [`Delivery staging cleanup failed: ${result.stagingError}`] : []),
      `Verifier generations removed: ${result.removed.length}`,
      ...result.removed,
    ].join("\n");
  }

  const lines = [];
  if (action === "prepare") {
    lines.push("Verifier generation prepared; the active generation did not change.");
  } else if (action === "activate") {
    lines.push("Verifier generation activated for new runs.");
  } else {
    lines.push("Active verifier generation selected for new runs:");
  }
  lines.push(...generationIdentity(result));
  if (action === "prepare") {
    lines.push(`Activate: /verifier generation activate ${result.id}`);
  } else if (action !== "activate") {
    lines.push(`Coordinator source: ${result.sourcePackage}`);
    lines.push(`Provider package directory: ${result.packageDirectory}`);
    for (const provider of result.identity.packages) {
      if (provider.package === "omp-verifier") continue;
      lines.push(`Provider: ${provider.package} ${provider.version}`);
    }
  }
  return lines.join("\n");
}

export function formatSlashCloseoutReceipt(receipt) {
  return [
    "Closeout receipt prepared; this is not PASS.",
    `Captured resources: ${receipt.resourceCount}`,
    `Task: ${receipt.taskId}`,
    `Captured at: ${receipt.capturedAt}`,
    `Receipt: ${receipt.receiptPath}`,
    "After authorized cleanup or retention, check the receipt:",
    `/verifier closeout verify ${receipt.receiptPath}`,
  ].join("\n");
}

function generationIdentity(generation) {
  const coordinator = generation.identity.packages.find((provider) => provider.package === "omp-verifier");
  return [
    `Coordinator version: ${coordinator?.version ?? "Unavailable"}`,
    `Generation ID: ${generation.id}`,
    `Generation digest: ${generation.identity.digest}`,
  ];
}
