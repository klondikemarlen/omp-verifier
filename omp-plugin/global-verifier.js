import { homedir } from "node:os";
import { join } from "node:path";

import { activeGeneration } from "#root/bin/runtime/omp-verifier-runtime.mjs";
import { removeManagedVerifierSetup } from "#root/omp-plugin/managed-verifier-setup.js";
import { installRuntime, runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import { readVerifierMode } from "#root/omp-plugin/verifier-mode.js";

function resolveAgentDir(ctx) {
  return ctx.agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
}

export async function installGlobalVerifier(ctx) {
  const agentDir = resolveAgentDir(ctx);
  await removeManagedVerifierSetup(agentDir);
  await installRuntime(agentDir);
}

async function configuredSettings(agentDir) {
  try {
    return await readVerifierMode(agentDir);
  } catch (settingsError) {
    return { mode: null, tier: null, settingsError };
  }
}

export async function collectGlobalVerifierStatus(ctx) {
  const agentDir = resolveAgentDir(ctx);
  const paths = runtimePaths(agentDir);
  const [generation, settings] = await Promise.all([
    activeGeneration(paths.root).then(
      (value) => ({ value }),
      (error) => ({ error: error.message }),
    ),
    configuredSettings(agentDir),
  ]);

  return { ...settings, generation };
}
