import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { activeGeneration, generationDirectory, withRuntimeLock } from "#root/bin/omp-verifier-runtime.mjs";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";

export const rosterFile = "WATCHDOG.yml";
const guidanceFile = "WATCHDOG.md";
const advisorStart = "# omp-verifier: advisor begin";
const advisorEnd = "# omp-verifier: advisor end";
const advisorBlock = new RegExp(
  `^${advisorStart}\\r?\\n(?:(?!${advisorStart}\\r?$)[^\\r\\n]*\\r?\\n)*?${advisorEnd}(?:\\r?\\n|$)`,
  "gm",
);
const legacyGeneratedMarker = "# omp-verifier: generated";

export function managedSetupPaths(agentDir) {
  return {
    rosterPath: join(agentDir, rosterFile),
    guidancePath: join(agentDir, "verifier", guidanceFile),
  };
}

export async function readText(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export async function writeManagedVerifierSetup(agentDir) {
  const { rosterPath, guidancePath } = managedSetupPaths(agentDir);
  return [await writeGuidanceFile(guidancePath, agentDir), await writeWatchdogFile(rosterPath, guidancePath)];
}

export async function removeManagedVerifierSetup(agentDir) {
  const { rosterPath, guidancePath } = managedSetupPaths(agentDir);
  return [await removeWatchdogFile(rosterPath), await removeGuidanceFile(guidancePath, agentDir)];
}

function verifierAdvisor(guidancePath) {
  return [
    advisorStart,
    "  - name: verifier",
    "    tools: [bash]",
    "    instructions: |",
    `      @${guidancePath}`,
    "      This managed verifier inherits OMP's advisor role. For semantic assessment use --model advisor; the CLI resolves the checkout's modelRoles.advisor including its effort. Do not ask the operator to restate it.",
    advisorEnd,
  ];
}

function withoutLegacyGeneratedPreamble(content) {
  if (!content.startsWith(`${legacyGeneratedMarker}\n`)) return content;

  return content.replace(`${legacyGeneratedMarker}\n`, "").replace(/^instructions: \|\n(?: {2}.*\n)*\n/, "");
}

function withVerifierAdvisor(content, guidancePath) {
  const base = withoutLegacyGeneratedPreamble(content.replace(advisorBlock, "").replace(/\n{3,}/g, "\n\n")).trimEnd();
  const lines = (base || "advisors:\n  - name: default").split("\n");
  let advisors = lines.findIndex((line) => /^advisors:\s*$/.test(line));

  if (advisors === -1) {
    lines.push("", "advisors:", "  - name: default");
    advisors = lines.length - 2;
  }

  let end = lines.findIndex((line, index) => index > advisors && /^\S/.test(line));
  if (end === -1) {
    end = lines.length;
  }

  let defaultIndex = lines.slice(advisors + 1, end).findIndex((line) => /^ {2}- name: default\s*$/.test(line));
  if (defaultIndex === -1) {
    lines.splice(advisors + 1, 0, "  - name: default");
    defaultIndex = 0;
    end += 1;
  }

  defaultIndex += advisors + 1;
  const nextBlock = lines.findIndex((line, index) => index > defaultIndex && line && !/^ {4}/.test(line));
  lines.splice(nextBlock === -1 ? end : nextBlock, 0, "", ...verifierAdvisor(guidancePath), "");
  return `${lines.join("\n").replace(/\s*$/, "")}\n`;
}

async function shippedGuidance(agentDir) {
  const paths = runtimePaths(agentDir);
  return withRuntimeLock(paths.root, async () => {
    const generation = await activeGeneration(paths.root);
    const directory = generationDirectory(paths.root, generation.id);
    const template = await readFile(join(directory, "node_modules", "omp-verifier", guidanceFile), "utf8");
    const quotedCliPath = `'${paths.launcher.replaceAll("'", "'\"'\"'")}'`;
    return template.replaceAll("{{OMP_VERIFIER_CLI}}", () => quotedCliPath);
  });
}

async function writeGuidanceFile(path, agentDir) {
  const content = await shippedGuidance(agentDir);
  const current = await readText(path);
  if (current === content) {
    return `kept verifier guidance ${path}`;
  }

  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, content, { flag: current === null ? "wx" : "w", mode: 0o600 });
  return `${current === null ? "created" : "refreshed"} verifier guidance ${path}`;
}

async function removeGuidanceFile(path, agentDir) {
  const current = await readText(path);
  if (current === null) return `Guidance: Already absent — ${path}`;

  let shipped;
  try {
    shipped = await shippedGuidance(agentDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;

    return `Guidance: Kept the file because the active template is unavailable — ${path}`;
  }
  if (current !== shipped) return `Guidance: Kept the customized file — ${path}`;

  await unlink(path);
  return `Guidance: Removed the managed file — ${path}`;
}

async function writeWatchdogFile(path, guidancePath) {
  const current = await readText(path);
  const next = withVerifierAdvisor(current || "", guidancePath);
  if (next === current) return `kept verifier advisor ${path}`;

  await writeFile(path, next, { flag: current === null ? "wx" : "w" });
  return `${current === null ? "created" : "refreshed"} verifier advisor ${path}`;
}

async function removeWatchdogFile(path) {
  const current = await readText(path);
  if (current === null) return `Global roster: Already absent — ${path}`;

  const next = current.replace(advisorBlock, "");
  if (next === current) return `Global roster: No managed verifier advisor to remove — ${path}`;

  await writeFile(path, next, { flag: "w" });
  return `Global roster: Removed the managed verifier advisor — ${path}`;
}
