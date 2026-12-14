import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { activeGeneration } from "#root/bin/omp-verifier-runtime.mjs";
import {
  managedSetupPaths,
  readText,
  removeManagedVerifierSetup,
  rosterFile,
  writeManagedVerifierSetup,
} from "#root/omp-plugin/managed-verifier-setup.js";
import { installRuntime, runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import { readVerifierMode } from "#root/omp-plugin/verifier-mode.js";

function resolveAgentDir(ctx) {
  return ctx.agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent");
}

export async function installGlobalVerifier(ctx) {
  const agentDir = resolveAgentDir(ctx);
  const { mode, modeError, projectRoots } = await configuredMode(agentDir);
  let changes;
  if (mode !== "advisor") {
    changes = await removeManagedVerifierSetup(agentDir);
  }

  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  await installRuntime(agentDir);
  if (modeError) throw modeError;

  if (mode === "advisor") {
    changes = await writeManagedVerifierSetup(agentDir);
  }
  return { mode, changes, projectRoots };
}

export async function uninstallGlobalVerifier(ctx) {
  if (process.env.OMP_VERIFIER_UPGRADE === "1") {
    return ["Setup: Retained the active verifier during package replacement."];
  }

  return removeManagedVerifierSetup(resolveAgentDir(ctx));
}

function advisorNames(content) {
  return [...content.matchAll(/^ {2}- name: (.+)$/gm)].map(([, name]) => name);
}

async function configuredMode(agentDir) {
  try {
    return await readVerifierMode(agentDir);
  } catch (modeError) {
    return { mode: null, modeError };
  }
}

export async function collectGlobalVerifierStatus(cwd, ctx) {
  const agentDir = resolveAgentDir(ctx);
  const { rosterPath: globalPath, guidancePath } = managedSetupPaths(agentDir);
  const projectPath = join(cwd, rosterFile);
  const paths = runtimePaths(agentDir);
  const [global, project, guidance, generation, modeStatus] = await Promise.all([
    readText(globalPath),
    readText(projectPath),
    readText(guidancePath),
    activeGeneration(paths.root).then(
      (value) => ({ value }),
      (error) => ({ error: error.message }),
    ),
    configuredMode(agentDir),
  ]);

  return {
    ...modeStatus,
    globalPath,
    globalNames: global === null ? null : advisorNames(global),
    projectPath,
    projectNames: project === null ? null : advisorNames(project),
    guidancePath,
    isGuidanceInstalled: guidance !== null,
    generation,
  };
}
