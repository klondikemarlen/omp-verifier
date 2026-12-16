import { formatRunTimings, formatVerificationResults } from "#root/omp-plugin/reporters.js";
import { legacyModeNotice, modelReviewConsent, projectToolsConsent } from "#root/omp-plugin/verifier-mode.js";
import packageManifest from "../package.json" with { type: "json" };

export function formatVerifierStatus(status, { automaticChecks, details = false }) {
  const { mode, modeError, generation, legacyCheckoutMode, manualTier, automaticTier, modelReview } = status;
  const lines = [];
  const automaticLabel = automaticTier === "balanced" ? "Balanced" : "Budget";

  if (automaticChecks === "enabled") {
    lines.push(
      `After edits: ${automaticLabel} · ${automaticTier === "balanced" ? "format, lint, and file checks" : "format and lint"}`,
    );
  } else if (automaticChecks === "unsupported-session") {
    lines.push(`After edits: Off here (${automaticLabel} needs an interactive OMP session)`);
  } else if (automaticChecks === "no-checkout") {
    lines.push(`After edits: Off here (${automaticLabel} needs a Git checkout)`);
  } else if (automaticChecks === "unresolved") {
    lines.push(`After edits: Unavailable here (could not resolve the Git checkout)`);
  } else {
    lines.push("After edits: Off");
  }
  const manualLabel = manualTier ? manualTier[0].toUpperCase() + manualTier.slice(1) : "tier unavailable";
  lines.push(`Run now: /verifier run · ${manualLabel}`);
  if (automaticChecks === "enabled" && automaticTier === "balanced") {
    lines.push(
      modelReview
        ? "Model review: After edits · up to one eligible low-cost check"
        : `Model review: On demand · enable with ${modelReviewConsent}`,
    );
  } else {
    lines.push("Model review: On demand only");
  }

  if (modeError) {
    lines.push("Saved mode unreadable. Use /verifier mode command-only.");
  } else if (legacyCheckoutMode) {
    lines.push(legacyModeNotice, `To opt in globally: /verifier mode automatic ${projectToolsConsent}`);
  }
  if (!generation.value) lines.push("Verification runtime unavailable. See /verifier generation status.");

  if (!details) {
    lines.push("Details: /verifier status --details");
    return { title: "Verifier status", lines };
  }

  lines.push(`Profile mode: ${mode ?? "Unavailable"}`, `Loaded plugin: ${packageManifest.version}`);
  if (modeError) {
    lines.push(`Mode error details: ${modeError.message}`);
  }
  if (generation.value) {
    lines.push(...generationIdentity(generation.value));
  } else {
    lines.push(`Generation error: ${generation.error}`);
  }

  return { title: "Verifier status details", lines };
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
    if (result.length === 0) {
      return "No verifier generations were removed.";
    }

    return [`Verifier generations removed: ${result.length}`, ...result].join("\n");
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
