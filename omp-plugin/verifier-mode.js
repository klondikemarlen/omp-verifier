import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { atomicJson, readJson, withRuntimeLock } from "#root/bin/omp-verifier-runtime.mjs";

export const verifierModes = ["command-only", "automatic"];
export const projectToolsConsent = "--allow-project-tools";
const usage = `mode [command-only|automatic ${projectToolsConsent}]`;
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
  if (mode === "automatic" || mode === "command-only") return { mode };
  if (mode === "advisor") return { mode: "command-only" };
  if (mode?.mode === "automatic" || mode?.mode === "automatic-budget") {
    return { mode: "command-only", legacyCheckoutMode: true };
  }

  throw new InvalidVerifierMode(`Invalid saved verifier mode at ${path}.`);
}

export async function verifierModeCommand(args, agentDir) {
  const [mode, consent] = args;
  if (args.length === 0) {
    const configured = await readVerifierMode(agentDir);
    return configured.legacyCheckoutMode
      ? `Verifier mode: ${configured.mode}\n${legacyModeNotice}`
      : `Verifier mode: ${configured.mode}`;
  }

  if (mode === "automatic" && args.length === 1) {
    throw new Error(
      `Automatic runs formatting and lint in all eligible Git checkouts, including project-local linter code.\n` +
        `To enable it, use mode automatic ${projectToolsConsent}.`,
    );
  }
  if (
    !(mode === "command-only" && args.length === 1) &&
    !(mode === "automatic" && args.length === 2 && consent === projectToolsConsent)
  ) {
    throw new Error(`Usage: ${usage}`);
  }

  const path = preferencePath(agentDir);
  await withRuntimeLock(dirname(path), () => atomicJson(path, mode));
  return `Verifier mode: ${mode}\nApplies across this profile from the next turn.`;
}
