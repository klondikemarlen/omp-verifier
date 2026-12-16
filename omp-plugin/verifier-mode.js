import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { atomicJson, readJson, withRuntimeLock } from "#root/bin/omp-verifier-runtime.mjs";

export const verifierModes = ["command-only", "automatic"];
export const projectToolsConsent = "--allow-project-tools";
export const automaticTiers = ["budget", "balanced"];
const usage = `mode [command-only|automatic ${projectToolsConsent} [--tier ${automaticTiers.join("|")}]]`;
export const legacyModeNotice = "Checkout-only Automatic was retired. Global Automatic has not been enabled.";

export class InvalidVerifierMode extends Error {
  constructor(message, options) {
    super(`${message} Use ${usage} to select a valid mode.`, options);
  }
}

function preferencePath(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent")) {
  return join(agentDir, "verifier", "preferences", "mode.json");
}

export async function readVerifierMode(agentDir) {
  const path = preferencePath(agentDir);
  let mode;
  try {
    mode = await readJson(path);
  } catch (error) {
    if (error.code === "ENOENT") return { mode: "command-only" };
    if (error instanceof SyntaxError)
      throw new InvalidVerifierMode(`Invalid saved verifier mode at ${path}.`, { cause: error });

    throw new InvalidVerifierMode(`Could not read verifier mode at ${path}: ${error.message}.`, { cause: error });
  }
  if (mode === "command-only") return { mode };
  if (mode === "automatic") return { mode, automaticTier: "budget" };
  if (mode?.mode === "automatic" && automaticTiers.includes(mode.automaticTier)) {
    return { mode: mode.mode, automaticTier: mode.automaticTier };
  }
  if (mode === "advisor") return { mode: "command-only" };
  if (mode?.mode === "automatic-budget" || (mode?.mode === "automatic" && !Object.hasOwn(mode, "automaticTier"))) {
    return { mode: "command-only", legacyCheckoutMode: true };
  }

  throw new InvalidVerifierMode(`Invalid saved verifier mode at ${path}.`);
}

export async function verifierModeCommand(args, agentDir) {
  const [mode, consent, tierFlag, tier] = args;
  if (args.length === 0) {
    const configured = await readVerifierMode(agentDir);
    return [
      `Verifier mode: ${configured.mode}`,
      configured.legacyCheckoutMode ? legacyModeNotice : undefined,
      configured.automaticTier ? `Automatic tier: ${configured.automaticTier}` : undefined,
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (mode === "automatic" && args.length === 1) {
    throw new Error(
      `Automatic runs formatting and lint in all eligible Git checkouts, including project-local configs and plugins.\n` +
        `To enable it, use mode automatic ${projectToolsConsent}.`,
    );
  }
  const automaticTier = tier ?? "budget";
  const enablingAutomatic =
    mode === "automatic" &&
    consent === projectToolsConsent &&
    (args.length === 2 || (args.length === 4 && tierFlag === "--tier" && automaticTiers.includes(tier)));
  if (!enablingAutomatic && !(mode === "command-only" && args.length === 1)) {
    throw new Error(`Usage: ${usage}`);
  }

  const path = preferencePath(agentDir);
  const preference = enablingAutomatic && automaticTier === "balanced" ? { mode, automaticTier } : mode;
  await withRuntimeLock(dirname(path), () => atomicJson(path, preference));
  const selection = enablingAutomatic ? `\nAutomatic tier: ${automaticTier}` : "";
  return `Verifier mode: ${mode}${selection}\nApplies across this profile from the next turn.`;
}
