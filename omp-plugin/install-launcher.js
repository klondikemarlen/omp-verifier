import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { privateDirectory } from "#root/bin/omp-verifier-runtime.mjs";

const modules = [
  "storage-lock.mjs",
  "delivery-verification.mjs",
  "delivery-handoff-store.mjs",
  "review-storage.mjs",
  "review-retention.mjs",
  "omp-verifier-runtime.mjs",
];

async function publish(path, contents) {
  try {
    if ((await readFile(path)).equals(contents)) return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: "wx", mode: 0o700 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function installLauncher(launcher) {
  const sources = await Promise.all(modules.map((name) => readFile(new URL(`../bin/${name}`, import.meta.url))));
  const digest = createHash("sha256");
  for (const [index, source] of sources.entries()) {
    digest.update(`${modules[index]}:${source.length}:`).update(source);
  }
  // A running Node process may still be resolving imports from the previous graph.
  // Only the entry point changes in place, after every dependency is available.
  const graph = `launcher-${digest.digest("hex")}`;
  const directory = join(dirname(launcher), graph);
  await privateDirectory(directory);
  for (const [index, source] of sources.entries()) {
    await publish(join(directory, modules[index]), source);
  }
  const entry = `#!/usr/bin/env node
import { launch } from "./${graph}/omp-verifier-runtime.mjs";
await launch(import.meta.url);
`;
  await publish(launcher, Buffer.from(entry));
}
