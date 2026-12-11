import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { atomicJson, privateDirectory, readJson } from "#root/bin/omp-verifier-runtime.mjs";

export const manualTiers = ["budget", "balanced", "quality"];
const usage = "tier [budget|balanced|quality|reset]";

function preferencePath(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent")) {
  return join(agentDir, "verifier", "preferences", "manual-tier.json");
}

export async function readManualTier(agentDir) {
  try {
    const tier = await readJson(preferencePath(agentDir));
    if (!manualTiers.includes(tier)) throw new Error("Invalid saved manual tier; use tier reset.");
    return tier;
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function manualTierCommand(args, agentDir) {
  let [tier] = args;
  if (args.length > 1) throw new Error(`Usage: ${usage}`);
  if (tier === undefined) {
    tier = await readManualTier(agentDir);
  } else if (tier === "reset") {
    await rm(preferencePath(agentDir), { force: true });
    tier = undefined;
  } else if (manualTiers.includes(tier)) {
    const path = preferencePath(agentDir);
    await privateDirectory(dirname(path));
    await atomicJson(path, tier);
  } else {
    throw new Error(`Usage: ${usage}`);
  }
  return `Manual verification tier: ${tier ?? "not set (built-in defaults)"}`;
}
