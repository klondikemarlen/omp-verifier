import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { activeGeneration, generationDirectory, withRuntimeLock } from "#root/bin/runtime/omp-verifier-runtime.mjs";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";

const guidanceFile = "WATCHDOG.md";
// SHA-256 of the last packaged advisor prompt before launcher substitution.
const retiredTemplateHash = "329c55202b020d3f65d2181db490352e25ad7bbd983e06564f942b30d9245216";
const launcherPlaceholder = "{{OMP_VERIFIER_CLI}}";
const advisorStart = "# omp-verifier: advisor begin";
const advisorEnd = "# omp-verifier: advisor end";
const advisorBlock = new RegExp(
  `^${advisorStart}\\r?\\n(?:(?!${advisorStart}\\r?$)[^\\r\\n]*\\r?\\n)*?${advisorEnd}(?:\\r?\\n|$)`,
  "gm",
);

export async function removeManagedVerifierSetup(agentDir) {
  const rosterPath = join(agentDir, "WATCHDOG.yml");
  const guidancePath = join(agentDir, "verifier", guidanceFile);
  return [await removeWatchdogFile(rosterPath), await removeGuidanceFile(guidancePath, agentDir)];
}

async function readOptionalFile(path, encoding) {
  try {
    return await readFile(path, encoding);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function activeGuidanceTemplate(root) {
  try {
    return await withRuntimeLock(root, async () => {
      const generation = await activeGeneration(root);
      const directory = generationDirectory(root, generation.id);
      return readFile(join(directory, "node_modules", "omp-verifier", guidanceFile), "utf8");
    });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function matchesRetiredGuidance(current, quotedLauncher) {
  const normalized = current.toString("utf8").replaceAll(quotedLauncher, () => launcherPlaceholder);
  return createHash("sha256").update(normalized).digest("hex") === retiredTemplateHash;
}

async function removeGuidanceFile(path, agentDir) {
  const current = await readOptionalFile(path);
  if (current === null) return `Guidance: Already absent — ${path}`;

  const { launcher, root } = runtimePaths(agentDir);
  const quotedLauncher = `'${launcher.replaceAll("'", "'\"'\"'")}'`;
  if (!matchesRetiredGuidance(current, quotedLauncher)) {
    // An older installation may still have its original template in the active generation.
    const activeTemplate = await activeGuidanceTemplate(root);
    if (
      activeTemplate === null ||
      !current.equals(Buffer.from(activeTemplate.replaceAll(launcherPlaceholder, () => quotedLauncher)))
    ) {
      return `Guidance: Kept the customized file — ${path}`;
    }
  }

  await rm(path, { force: true });
  return `Guidance: Removed the managed file — ${path}`;
}

async function removeWatchdogFile(path) {
  // Match the ASCII markers without re-encoding the surrounding user content.
  const current = await readOptionalFile(path, "latin1");
  if (current === null) return `Global roster: Already absent — ${path}`;

  const next = current.replace(advisorBlock, "");
  if (next === current) return `Global roster: No managed verifier advisor to remove — ${path}`;

  await writeFile(path, next, "latin1");
  return `Global roster: Removed the managed verifier advisor — ${path}`;
}
