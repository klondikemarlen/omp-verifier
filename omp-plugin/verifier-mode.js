import { homedir } from "node:os";
import { join } from "node:path";

import { atomicJson, readJson, withRuntimeLock } from "#root/bin/omp-verifier-runtime.mjs";

export const verifierModes = ["manual", "automatic"];
export const verifierTiers = ["budget", "balanced", "quality"];
export const projectToolsConsent = "--allow-project-tools";
export const modelReviewConsent = "--allow-model-review";
export const legacyModeNotice = "Checkout-only Automatic was retired. Global Automatic has not been enabled.";
const usage = `mode [manual|automatic ${projectToolsConsent} [${modelReviewConsent}]]`;
const tierUsage = `tier [${verifierTiers.join("|")}]`;
const preferenceVersion = 2;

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
  if (saved?.version === 1 || saved?.version === preferenceVersion) {
    // Version 1 could not grant project-tool or model-sharing consent for Automatic Quality.
    if (
      !verifierModes.includes(saved.mode) ||
      !verifierTiers.includes(saved.tier) ||
      (saved.version === 1 && saved.mode === "automatic" && saved.tier === "quality")
    ) {
      throw new InvalidPreference("Invalid saved verifier mode or tier. Use mode manual to reset.");
    }
    return settings(saved.mode, saved.tier, saved.modelReview);
  }

  // Preserve the active after-edit scope rather than upgrading a background check to the old run tier.
  if (saved === "automatic") return settings("automatic", "budget");
  if (saved?.mode === "automatic" && ["budget", "balanced"].includes(saved.automaticTier)) {
    return settings("automatic", saved.automaticTier, saved.modelReview);
  }
  const legacyCheckoutMode =
    saved?.mode === "automatic-budget" || (saved?.mode === "automatic" && !Object.hasOwn(saved, "automaticTier"));
  if (!legacyCheckoutMode && saved !== "command-only" && saved !== "advisor") {
    throw new InvalidPreference("Invalid saved verifier mode. Use mode manual to reset.");
  }
  const tier = await readPreference(join(directory, "manual-tier.json"), "balanced");
  if (!verifierTiers.includes(tier))
    throw new InvalidPreference(`Invalid saved verifier tier; set one with ${tierUsage}.`);
  return { mode: "manual", tier, legacyCheckoutMode };
}

function settings(mode, tier, consent) {
  const modelReview = mode === "automatic" && tier !== "budget" && consent === true;
  return { mode, tier, modelReview };
}

async function updateSettings(agentDir, change) {
  const directory = preferences(agentDir);
  return withRuntimeLock(directory, async () => {
    let current;
    try {
      current = await readVerifierMode(agentDir);
    } catch (error) {
      if (!(error instanceof InvalidPreference) || change.mode === "automatic") throw error;
      current = settings("manual", "balanced");
    }
    const { mode = current.mode, tier = current.tier } = change;
    if (change.modelReview && tier === "budget") {
      throw new Error("Automatic model review requires tier balanced or quality.");
    }

    const consent = change.modelReview ?? (tier === current.tier && current.modelReview);
    const next = settings(mode, tier, consent);
    await atomicJson(join(directory, "mode.json"), { version: preferenceVersion, ...next });
    return next;
  });
}

export async function verifierModeCommand(args, agentDir) {
  const [mode, consent, review] = args;
  if (mode === "automatic" && args.length === 1) {
    const current = await readVerifierMode(agentDir);
    if (current.mode === "automatic") return describeMode(current);
    throw new Error(
      `Automatic runs project tools in all eligible Git checkouts, including project-local configs and plugins.\nTo enable it, use mode automatic ${projectToolsConsent}.`,
    );
  }
  const automatic =
    mode === "automatic" &&
    consent === projectToolsConsent &&
    (args.length === 2 || (args.length === 3 && review === modelReviewConsent));
  if (args.length && !automatic && !(mode === "manual" && args.length === 1)) throw new Error(`Usage: ${usage}`);

  const configured = args.length
    ? await updateSettings(agentDir, { mode, modelReview: review === modelReviewConsent })
    : await readVerifierMode(agentDir);
  const description = describeMode(configured);
  return args.length ? `${description}\nApplies across this profile from the next turn.` : description;
}

function describeMode(configured) {
  const lines = [`Verifier mode: ${configured.mode}`, `Verifier tier: ${configured.tier}`];
  if (configured.legacyCheckoutMode) lines.push(legacyModeNotice);
  if (configured.modelReview)
    lines.push("Automatic model review: enabled; eligible source evidence is sent to the OMP smol model.");
  return lines.join("\n");
}

export async function verifierTierCommand(args, agentDir) {
  const [tier] = args;
  if (args.length > 1 || (args.length && !verifierTiers.includes(tier))) throw new Error(`Usage: ${tierUsage}`);
  const configured = args.length ? await updateSettings(agentDir, { tier }) : await readVerifierMode(agentDir);
  return `Verifier tier: ${configured.tier}`;
}
