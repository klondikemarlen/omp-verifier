import { formatRunTimings, formatVerificationResults } from "#root/omp-plugin/reporters.js";
import packageManifest from "../package.json" with { type: "json" };

export function formatVerifierStatus(status, { active, automaticChecks, details = false }) {
  const { mode, modeError, generation } = status;
  const activeMode = active.mode;
  const restartPending =
    !modeError && (mode !== activeMode || JSON.stringify(status.projectRoots) !== JSON.stringify(active.projectRoots));
  const lines = [];

  if (automaticChecks === "enabled") {
    lines.push("Automatic checks: Formatting and lint after edits (no model)");
  } else {
    lines.push("Verification here: On demand (/verifier run)");
    if (automaticChecks === "unselected") {
      lines.push("Automatic checks: Off here (not in the active checkout selection).");
      if (!restartPending && !modeError) {
        lines.push("To enroll a Git checkout: /verifier mode automatic, then restart OMP.");
      }
    } else if (automaticChecks === "unsupported-session") {
      lines.push("Automatic checks: Off in this type of OMP session.");
    } else if (automaticChecks === "unresolved") {
      lines.push("Automatic checks: Could not resolve the current checkout.");
    } else if (activeMode === "command-only") {
      lines.push("Automatic checks: Off (on-demand profile mode).");
    }
  }
  lines.push("Model review: On demand only");

  if (modeError) {
    lines.push("Saved mode unreadable. Use /verifier mode command-only, then restart OMP.");
  } else if (restartPending) {
    const next = mode === activeMode ? "a changed automatic checkout selection" : mode;
    lines.push(`Profile change pending: ${next}. Restart OMP to apply.`);
  }
  if (!generation.value) lines.push("Verification runtime unavailable. See /verifier generation status.");

  if (!details) {
    lines.push("Details: /verifier status --details");
    return { title: "Verifier status", lines };
  }

  lines.push(
    `Loaded plugin: ${packageManifest.version}`,
    `Session mode: ${activeMode ?? "Unavailable"}`,
    `Saved profile mode: ${mode ?? "Unavailable"}`,
    ...(active.projectRoots ?? []).map((root) => `Active automatic checkout: ${root}`),
    ...(status.projectRoots ?? []).map((root) => `Saved automatic checkout: ${root}`),
  );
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
