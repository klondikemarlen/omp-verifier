import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { atomicJson, privateDirectory, readJson } from "#root/bin/omp-verifier-runtime.mjs";
import { deliveryGit } from "#root/omp-plugin/delivery-git.js";
import { removeManagedVerifierSetup } from "#root/omp-plugin/managed-verifier-setup.js";

export const verifierModes = ["command-only", "automatic-budget", "advisor"];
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
    if (error.code === "ENOENT") return { mode: "advisor" };
    if (error instanceof SyntaxError)
      throw new InvalidVerifierMode(`Invalid saved verifier mode at ${path}.`, { cause: error });

    throw new InvalidVerifierMode(`Could not read verifier mode at ${path}: ${error.message}.`, { cause: error });
  }
  if (mode === "advisor" || mode === "command-only") return { mode };
  if (mode?.mode === "automatic-budget" && typeof mode.projectRoot === "string" && isAbsolute(mode.projectRoot)) {
    return { mode: mode.mode, projectRoot: mode.projectRoot };
  }

  throw new InvalidVerifierMode(`Invalid saved verifier mode at ${path}.`);
}

export async function verifierModeCommand(
  args,
  agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"),
  cwd = process.cwd(),
) {
  const [mode] = args;
  if (args.length === 0) {
    const configured = await readVerifierMode(agentDir);

    return [
      `Verifier mode: ${configured.mode}`,
      configured.projectRoot && `Automatic Budget checkout: ${configured.projectRoot}`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  if (args.length !== 1 || !verifierModes.includes(mode)) throw new Error(`Usage: ${usage}`);

  const lines = [`Verifier mode: ${mode}`];
  let preference = mode;
  if (mode === "automatic-budget") {
    const root = await deliveryGit(cwd, ["rev-parse", "--show-toplevel"]).catch((cause) => {
      throw new Error("Select automatic-budget from the Git checkout you want to enable.", { cause });
    });
    const projectRoot = await realpath(root.trimEnd());
    preference = { mode, projectRoot };
    lines.push(
      `Automatic Budget checkout: ${projectRoot}`,
      "Scope: Formatting and lint only; project requirements are not assessed.",
    );
  }

  const path = preferencePath(agentDir);
  await privateDirectory(dirname(path));
  await atomicJson(path, preference);

  if (mode !== "advisor") {
    try {
      lines.push(...(await removeManagedVerifierSetup(agentDir)));
    } catch (error) {
      throw new Error(
        `Saved ${mode} mode, but managed advisor cleanup could not complete: ${error.message}. Retry mode ${mode} before restarting OMP.`,
        { cause: error },
      );
    }
  }
  lines.push("Restart OMP for this mode to take effect.");
  return lines.join("\n");
}
