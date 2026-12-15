import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { activeGeneration, generationDirectory, withRuntimeLock } from "#root/bin/omp-verifier-runtime.mjs";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";

const guidanceFile = "WATCHDOG.md";
const packagedTemplate = new URL(`../${guidanceFile}`, import.meta.url);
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

function matchesGeneratedGuidance(current, template, launcher) {
  const quotedLauncher = `'${launcher.replaceAll("'", "'\"'\"'")}'`;
  const generated = template.replaceAll("{{OMP_VERIFIER_CLI}}", () => quotedLauncher);
  return current.equals(Buffer.from(generated));
}

async function removeGuidanceFile(path, agentDir) {
  const current = await readOptionalFile(path);
  if (current === null) return `Guidance: Already absent — ${path}`;

  const { launcher, root } = runtimePaths(agentDir);
  const template = await readFile(packagedTemplate, "utf8");
  if (!matchesGeneratedGuidance(current, template, launcher)) {
    // An upgrade can still have guidance from its previously selected generation.
    const activeTemplate = await activeGuidanceTemplate(root);
    if (activeTemplate === null || !matchesGeneratedGuidance(current, activeTemplate, launcher)) {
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
