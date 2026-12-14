import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { atomicJson, readJson, withRuntimeLock } from "#root/bin/omp-verifier-runtime.mjs";
import { deliveryGit } from "#root/omp-plugin/delivery-git.js";
import { removeManagedVerifierSetup } from "#root/omp-plugin/managed-verifier-setup.js";

export const verifierModes = ["command-only", "automatic-budget", "advisor"];
const usage = `mode [${verifierModes.join("|")}] (use mode automatic-budget remove to opt this checkout out)`;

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
  if (mode?.mode === "automatic-budget") {
    const projectRoots = mode.projectRoots ?? [mode.projectRoot];
    if (
      Array.isArray(projectRoots) &&
      projectRoots.length &&
      projectRoots.every((root) => typeof root === "string" && isAbsolute(root))
    ) {
      return { mode: mode.mode, projectRoots: [...new Set(projectRoots)].sort() };
    }
  }

  throw new InvalidVerifierMode(`Invalid saved verifier mode at ${path}.`);
}

export async function verifierModeCommand(
  args,
  agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"),
  cwd = process.cwd(),
) {
  const [mode, operation] = args;
  if (args.length === 0) {
    const configured = await readVerifierMode(agentDir);

    return [
      `Verifier mode: ${configured.mode}`,
      ...(configured.projectRoots ?? []).map((root) => `Automatic Budget checkout: ${root}`),
    ].join("\n");
  }
  if (
    !verifierModes.includes(mode) ||
    (args.length !== 1 && !(args.length === 2 && mode === "automatic-budget" && operation === "remove"))
  ) {
    throw new Error(`Usage: ${usage}`);
  }

  let checkout;
  if (mode === "automatic-budget") {
    const root = await deliveryGit(cwd, ["rev-parse", "--show-toplevel"]).catch((cause) => {
      throw new Error("Select automatic-budget from a Git checkout.", { cause });
    });
    checkout = await realpath(root.trimEnd());
  }

  const path = preferencePath(agentDir);
  return withRuntimeLock(dirname(path), async () => {
    let preference = mode;
    const removing = operation === "remove";
    if (checkout) {
      const current = await readVerifierMode(agentDir).catch((error) => {
        if (removing || !(error instanceof InvalidVerifierMode)) throw error;
        return { mode: "command-only" };
      });
      const selected = new Set(current.projectRoots);
      if (removing && !selected.delete(checkout)) return "This checkout is not selected for Automatic Budget.";
      if (!removing) selected.add(checkout);

      preference = selected.size ? { mode, projectRoots: [...selected].sort() } : "command-only";
    }

    const savedMode = typeof preference === "string" ? preference : preference.mode;
    await atomicJson(path, preference);
    const lines = [`Verifier mode: ${savedMode}`];
    if (checkout) {
      lines.push(`Automatic Budget ${removing ? "removed" : "selected"} checkout: ${checkout}`);
    }
    if (savedMode !== "advisor") {
      try {
        lines.push(...(await removeManagedVerifierSetup(agentDir)));
      } catch (error) {
        throw new Error(`Saved ${savedMode} mode, but managed advisor cleanup could not complete: ${error.message}.`, {
          cause: error,
        });
      }
    }
    lines.push("Restart OMP for this mode to take effect.");
    return lines.join("\n");
  });
}
