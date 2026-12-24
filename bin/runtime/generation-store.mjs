import { createHash } from "node:crypto";
import { lstat, open, readdir } from "node:fs/promises";
import { readJson } from "./json-file.mjs";
import { join } from "node:path";
import { privateDirectory } from "./private-directory.mjs";
import { withStorageLock } from "./storage-lock.mjs";

export const GENERATION_ID = /^[a-f0-9-]{36}$/;

export function frozenGeneration(directory, metadata) {
  const packageDirectory = join(directory, "node_modules");
  const identity = JSON.stringify(metadata);
  return { packageDirectory, identity };
}

export function frozenVerificationGeneration({ packageDirectory, identity }) {
  return createHash("sha256").update(packageDirectory).update(`\0${identity}`).digest("hex");
}

export async function legacyGenerationDirectory(root, key) {
  let unresolved;
  for (const entry of await directories(join(root, "generations"))) {
    if (!entry.isDirectory() || !GENERATION_ID.test(entry.name)) continue;
    const directory = generationDirectory(root, entry.name);
    try {
      const generation = await readGeneration(directory, entry.name);
      if (generation.indexedHandoffs) continue;
      if (frozenVerificationGeneration(frozenGeneration(directory, generation.identity)) === key) return directory;
    } catch (error) {
      // Only an exact match can rule out an unreadable candidate.
      unresolved ??= error;
    }
  }
  if (unresolved) throw unresolved;
}

// Linux flock binds the lock to this open file description. Kernel cleanup
// releases it after a crash; activation never depends on stale-lock deletion.
export async function withRuntimeLock(root, action) {
  await privateDirectory(root);
  return withStorageLock(await open(join(root, "lock"), "a", 0o600), action);
}

export function generationDirectory(root, id) {
  if (typeof id !== "string" || !GENERATION_ID.test(id)) {
    throw new Error("Invalid verifier generation identity");
  }
  return join(root, "generations", id);
}

export async function activeGeneration(root) {
  const pointer = await readJson(join(root, "active.json"));
  return readGeneration(generationDirectory(root, pointer.id), pointer.id);
}

export async function readGeneration(directory, id) {
  const generation = await readJson(join(directory, "generation.json"));
  if (generation.id !== id || generation.identity?.id !== id || generation.protocol !== 1) {
    throw new Error("Incompatible verifier generation");
  }
  return generation;
}

export async function directories(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

export async function isDirectory(path) {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
