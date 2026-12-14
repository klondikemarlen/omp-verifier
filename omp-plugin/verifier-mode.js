import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { atomicJson, privateDirectory, readJson } from "#root/bin/omp-verifier-runtime.mjs";
import { removeManagedVerifierSetup } from "#root/omp-plugin/managed-verifier-setup.js";

export const verifierModes = ["command-only", "advisor"];
const usage = `mode [${verifierModes.join("|")}]`;

export class InvalidVerifierMode extends Error {
  constructor(message, options) {
    super(`${message} Use ${usage} to select a valid mode.`, options);
  }
}

function preferencePath(agentDir) {
  return join(agentDir, "verifier", "preferences", "mode.json");
}

export async function readVerifierMode(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent")) {
  const path = preferencePath(agentDir);
  let mode;
  try {
    mode = await readJson(path);
  } catch (error) {
    if (error.code === "ENOENT") return "advisor";
    if (error instanceof SyntaxError)
      throw new InvalidVerifierMode(`Invalid saved verifier mode at ${path}.`, { cause: error });

    throw new InvalidVerifierMode(`Could not read verifier mode at ${path}: ${error.message}.`, { cause: error });
  }
  if (!verifierModes.includes(mode)) {
    throw new InvalidVerifierMode(`Invalid saved verifier mode at ${path}.`);
  }

  return mode;
}

export async function verifierModeCommand(
  args,
  agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"),
) {
  const [mode] = args;
  if (args.length === 0) return `Verifier mode: ${await readVerifierMode(agentDir)}`;
  if (args.length !== 1 || !verifierModes.includes(mode)) throw new Error(`Usage: ${usage}`);

  const path = preferencePath(agentDir);
  await privateDirectory(dirname(path));
  await atomicJson(path, mode);

  const lines = [`Verifier mode: ${mode}`];
  if (mode === "command-only") {
    try {
      lines.push(...(await removeManagedVerifierSetup(agentDir)));
    } catch (error) {
      throw new Error(
        `Saved command-only mode, but managed advisor cleanup could not complete: ${error.message}. Retry mode command-only before restarting OMP.`,
        { cause: error },
      );
    }
  }
  lines.push("Restart OMP for this mode to take effect.");
  return lines.join("\n");
}
