import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  activeGeneration,
  atomicJson,
  directories,
  frozenGeneration,
  frozenVerificationGeneration,
  generationDirectory,
  GENERATION_ID,
  isDirectory,
  readJson,
} from "./generation-store.mjs";
import { privateDirectory } from "./private-directory.mjs";
import { collectDeliveryStaging, protectedDeliveryCheckouts } from "./delivery-handoff-store.mjs";
import { collectReviews, reviewCounts } from "./review-retention.mjs";

// The runtime lock excludes new coordinators. A lease also protects children
// surviving a launcher crash; a PID or a pending flag alone cannot decide that.
export async function collectGenerations(root, { automatic = false } = {}) {
  const active = await activeGeneration(root);
  const now = Date.now();
  const reportPath = join(root, "collection.json");
  const previous = await readJson(reportPath).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  const full = !automatic || previous?.active !== active.id || now - previous.sweptAt >= 3600000;
  const report = {
    active: active.id,
    sweptAt: full ? now : previous.sweptAt,
    removed: [],
    ...reviewCounts(),
  };
  Object.assign(report.retained, { active: 1, prepared: 0, leased: 0 });
  if (full) {
    try {
      if (!(await collectDeliveryStaging())) report.retained.locked++;
    } catch (error) {
      report.retained.staging = 1;
      report.stagingError = error.message;
    }
  }
  // The profile lock prevents a checking coordinator from retiring its
  // execution lease between the pin snapshot and generation removal.
  const { rootsForGeneration, deferred, inaccessible } = await protectedDeliveryCheckouts(root);
  if (inaccessible) report.retained.inaccessibleHandoffs = inaccessible;
  if (deferred) report.retained.terminalIndexEntries = deferred;
  const generations = join(root, "generations");
  await privateDirectory(generations);
  const reviews = join(root, "reviews");
  await privateDirectory(reviews);
  const ids = new Set([active.id]);
  if (full) {
    for (const directory of [generations, reviews]) {
      for (const entry of await directories(directory)) {
        if (entry.isDirectory() && GENERATION_ID.test(entry.name)) ids.add(entry.name);
      }
    }
  }
  for (const id of ids) {
    const directory = generationDirectory(root, id);
    try {
      const info = await lstat(directory).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      const installed = Boolean(info);
      if (installed && (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)) {
        throw new Error("Unknown generation owner");
      }
      let identity;
      let indexedHandoffs = false;
      if (installed) {
        const generation = await readJson(join(directory, "generation.json"));
        identity = generation.identity;
        indexedHandoffs = generation.indexedHandoffs === true;
        if (generation.id !== id || generation.protocol !== 1 || generation.identity?.id !== id) {
          throw new Error("Unknown generation");
        }
        if (!generation.activated) {
          report.retained.prepared++;
          continue;
        }
        if (!(await isDirectory(join(directory, "leases")))) throw new Error("Unknown generation leases");
        // Activation may have changed since the collector took its lease.
        const ownLease = id === active.id ? process.env.OMP_VERIFIER_COLLECTION_LEASE : undefined;
        const leases = await directories(join(directory, "leases"));
        if (leases.some((entry) => join(directory, "leases", entry.name) !== ownLease)) {
          report.retained.leased++;
          continue;
        }
      }
      const key = identity && frozenVerificationGeneration(frozenGeneration(directory, identity));
      const result = await collectReviews(join(reviews, id), rootsForGeneration(key), now, indexedHandoffs);
      report.expired += result.expired;
      report.payloadBytes += result.payloadBytes;
      for (const [reason, count] of Object.entries(result.retained)) report.retained[reason] += count;
      if (installed && id !== active.id && !result.pinned) {
        await rm(directory, { recursive: true });
        report.removed.push(id);
      }
    } catch {
      report.retained.uncertain++;
    }
  }
  if (full || report.expired) await atomicJson(reportPath, report);
  return report;
}
