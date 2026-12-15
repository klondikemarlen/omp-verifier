import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { atomicJson, privateDirectory, readJson } from "#root/bin/omp-verifier-runtime.mjs";

export const manualTiers = ["budget", "balanced", "quality"];
const usage = `tier [${manualTiers.join("|")}]`;

function preferencePath(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent")) {
  return join(agentDir, "verifier", "preferences", "manual-tier.json");
}

export async function readManualTier(agentDir) {
  try {
    const tier = await readJson(preferencePath(agentDir));
    if (!manualTiers.includes(tier)) throw new Error(`Invalid saved manual tier; set one with ${usage}.`);
    return tier;
  } catch (error) {
    if (error.code === "ENOENT") return "balanced";
    throw error;
  }
}

export async function manualTierCommand(args, agentDir) {
  const [tier] = args;
  if (args.length === 0) return `Manual verification tier: ${await readManualTier(agentDir)}`;
  if (args.length !== 1 || !manualTiers.includes(tier)) throw new Error(`Usage: ${usage}`);

  const path = preferencePath(agentDir);
  await privateDirectory(dirname(path));
  await atomicJson(path, tier);
  return `Manual verification tier: ${tier}`;
}
