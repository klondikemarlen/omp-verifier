import { homedir } from "node:os";
import { join } from "node:path";

import { withRuntimeLock } from "#root/bin/runtime/generation-store.mjs";
import { atomicJson, readJson } from "#root/bin/runtime/json-file.mjs";

export const verifierModes = ["manual", "automatic"];
export const verifierTiers = ["budget", "balanced", "quality"];
export const projectToolsConsent = "--allow-project-tools";
export const automaticActivation = `mode automatic ${projectToolsConsent}`;
export const automaticActivationDescription =
  "Project tools profile-wide; models get bounded source and may incur costs";
export const automaticActivationDisclosure = [
  "Automatic runs project tools in all eligible Git checkouts in this profile.",
  "This includes project-local configs and plugins.",
  "Model checks send bounded source evidence to configured model providers.",
  "Model calls may incur costs.",
];
export const automaticTierDescriptions = {
  budget: "Applicable scripts and low-cost model checks (@tiny)",
  balanced: "Budget plus medium-cost model checks (@smol)",
  quality: "Balanced plus high-cost and unlabeled model checks (@advisor)",
};
export const automaticTierHelp = verifierTiers.map((tier) => `${tier}: ${automaticTierDescriptions[tier]}`).join("\n");
export const automaticReactivationNotice = "Automatic was switched to Manual at the same tier. Re-enable it to opt in.";
const usage = `mode [manual|automatic ${projectToolsConsent}]`;
const tierUsage = `tier [${verifierTiers.join("|")}]`;
const preferenceVersion = 3;

class InvalidPreference extends Error {}

function preferences(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent")) {
  return join(agentDir, "verifier", "preferences");
}

async function readPreference(path, fallback) {
  try {
    return await readJson(path);
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    if (error instanceof SyntaxError)
      throw new InvalidPreference(`Invalid saved verifier mode or tier at ${path}. Use mode manual to reset.`, {
        cause: error,
      });
    throw error;
  }
}

export async function readVerifierMode(agentDir) {
  const directory = preferences(agentDir);
  const saved = await readPreference(join(directory, "mode.json"), "command-only");
  if (saved?.version === preferenceVersion || saved?.version === 2 || saved?.version === 1) {
    const { mode, tier } = saved;
    if (!verifierModes.includes(mode) || !verifierTiers.includes(tier)) {
      throw new InvalidPreference("Invalid saved verifier mode or tier. Use mode manual to reset.");
    }
    // Prior opt-ins did not authorize all model checks covered by the saved tier.
    if (saved.version !== preferenceVersion && mode === "automatic") {
      return { mode: "manual", tier, requiresAutomaticReactivation: true };
    }

    if (mode === "automatic" && saved.investigate === true) {
      const settings = { mode, tier, investigate: true };
      if (saved.promptHistory === true) {
        settings.promptHistory = true;
      }
      return settings;
    }
    return { mode, tier };
  }

  if (saved === "automatic") return { mode: "manual", tier: "budget", requiresAutomaticReactivation: true };
  if (saved?.mode === "automatic" && ["budget", "balanced"].includes(saved.automaticTier)) {
    return { mode: "manual", tier: saved.automaticTier, requiresAutomaticReactivation: true };
  }
  const legacyCheckoutMode =
    saved?.mode === "automatic-budget" || (saved?.mode === "automatic" && !Object.hasOwn(saved, "automaticTier"));
  if (!legacyCheckoutMode && saved !== "command-only" && saved !== "advisor") {
    throw new InvalidPreference("Invalid saved verifier mode. Use mode manual to reset.");
  }

  const tier = await readPreference(join(directory, "manual-tier.json"), "balanced");
  if (!verifierTiers.includes(tier)) {
    throw new InvalidPreference(`Invalid saved verifier tier; set one with ${tierUsage}.`);
  }
  if (legacyCheckoutMode) return { mode: "manual", tier, requiresAutomaticReactivation: true };

  return { mode: "manual", tier };
}

async function updateSettings(agentDir, change) {
  const directory = preferences(agentDir);
  return withRuntimeLock(directory, async () => {
    let current;
    try {
      current = await readVerifierMode(agentDir);
    } catch (error) {
      if (!(error instanceof InvalidPreference) || change.mode === "automatic") throw error;
      current = { mode: "manual", tier: "balanced" };
    }
    const { mode = current.mode, tier = current.tier } = change;
    const settings = { mode, tier };
    if (change.investigate ?? current.investigate) {
      settings.investigate = true;
      if (change.promptHistory ?? current.promptHistory) {
        settings.promptHistory = true;
      }
    }
    await atomicJson(join(directory, "mode.json"), { version: preferenceVersion, ...settings });
    return settings;
  });
}

export async function verifierModeCommand(args, agentDir) {
  const [mode, consent] = args;
  if (!args.length) return describeMode(await readVerifierMode(agentDir));
  if (args.length === 1 && (mode === "--help" || mode === "-h")) {
    return [`Usage: ${usage}`, ...automaticActivationDisclosure].join("\n");
  }
  if (mode === "automatic" && args.length === 1) {
    const current = await readVerifierMode(agentDir);
    if (current.mode === "automatic") return describeMode(current);

    const lines = [...automaticActivationDisclosure, `To enable it, use ${automaticActivation}.`];
    if (current.requiresAutomaticReactivation) lines.unshift(automaticReactivationNotice);
    throw new Error(lines.join("\n"));
  }
  const promptHistory = args.length === 4 && args[3] === "--prompt-history";
  const investigate = (args.length === 3 || promptHistory) && args[2] === "--investigate";
  const automatic = mode === "automatic" && consent === projectToolsConsent && (args.length === 2 || investigate);
  const manual = mode === "manual" && args.length === 1;
  if (!automatic && !manual) throw new Error(`Usage: ${usage}`);

  const configured = await updateSettings(agentDir, { mode, investigate, promptHistory });
  return `${describeMode(configured)}\nApplies across this profile from the next turn.`;
}

function describeMode({ mode, tier, requiresAutomaticReactivation, investigate, promptHistory }) {
  const lines = [`Verifier mode: ${mode}`, `Verifier tier: ${tier}`];
  if (mode === "automatic") {
    lines.push(`Automatic checks: ${automaticTierDescriptions[tier]}`, ...automaticActivationDisclosure);
    if (investigate) {
      lines.push("Independent reviewers can search project source and make additional model calls.");
      if (promptHistory) {
        lines.push("Quality Scoped Readability receives recent user and assistant text across this profile.");
      }
    }
  } else if (requiresAutomaticReactivation) {
    lines.push(automaticReactivationNotice, ...automaticActivationDisclosure, `To re-enable: ${automaticActivation}`);
  }

  return lines.join("\n");
}

export async function verifierTierCommand(args, agentDir) {
  const [tier] = args;
  if (args.length === 1 && (tier === "--help" || tier === "-h")) {
    return [`Usage: ${tierUsage}`, "Check scope by tier:", automaticTierHelp].join("\n");
  }
  if (args.length > 1 || (args.length && !verifierTiers.includes(tier))) throw new Error(`Usage: ${tierUsage}`);

  const configured = args.length ? await updateSettings(agentDir, { tier }) : await readVerifierMode(agentDir);
  return `Verifier tier: ${configured.tier}`;
}
