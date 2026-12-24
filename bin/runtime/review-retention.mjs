import {
  collectReviewInventory,
  decodePacket,
  decodeReview,
  hash,
  reviewActivity,
  REQUEST_ID,
  reviewFolders,
} from "./review-storage.mjs";
import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import { legacyDeliveryRetention } from "./delivery-handoff-store.mjs";
import { atomicJson } from "./json-file.mjs";
import { basename, dirname, join } from "node:path";

const WEEK = 7 * 24 * 60 * 60 * 1000;
const HASH = /^[a-f0-9]{64}$/;
const MAX_NOTICES = 128;

// Never follow links from a cache or treat an unreadable directory as empty.
async function owned(path, directory) {
  const info = await lstat(path);
  if (info.uid !== process.getuid() || info.mode & 0o077 || (directory ? !info.isDirectory() : !info.isFile())) {
    throw new Error(`Unrecognized verifier storage: ${path}`);
  }
  return info;
}

async function entries(path) {
  try {
    await owned(path, true);
    return await readdir(path);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function record(path) {
  await owned(path, false);
  return JSON.parse(await readFile(path, "utf8"));
}

async function notices(project) {
  try {
    return await record(join(project, "expired.json"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function rejectExpired(root, generation, namespace, id) {
  if (!HASH.test(namespace) || !REQUEST_ID.test(id)) return;
  let directory = root;
  for (const part of ["reviews", generation, namespace]) {
    directory = join(directory, part);
    const info = await lstat(directory).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info?.isDirectory()) return;
  }
  if ((await notices(directory)).some((item) => item.id === id)) {
    throw new Error(
      `Review ${id} expired. Run verifier run --fresh for the intended target; expired evidence cannot be reused.`,
    );
  }
}

async function retentionReason(project, state, request, activity, cutoff, preIndex) {
  if (!activity) return "uncertain";
  if (activity.assessing) return "assessment";
  if (activity.checkpoint) return "checkpoint";
  if (activity.last > cutoff) return activity.completed ? "recent" : "pending";

  // Read evidence only for expiry candidates. Continuations may not have submitted their first batch yet.
  return packetRetention(project, request, preIndex, state, activity);
}

// Superseded packets no longer have a current-state digest. Check their own
// delivery scope before retiring them, independently of the successor's age.
async function packetRetention(project, item, preIndex, state, activity) {
  try {
    await owned(item.path, false);
    const bytes = await readFile(item.path);
    const { payload } = state
      ? decodeReview(bytes, state, item.check, item.id, item.stateKey)
      : decodePacket(bytes, item.check, item.id, item.stateKey);
    if (
      payload.generation?.id !== basename(dirname(project)) ||
      hash(payload.scope.repositoryRoot) !== basename(project)
    )
      return "uncertain";
    if (activity && !activity.completed && payload.continuation) return "checkpoint";
    const delivery = preIndex && payload.scope.automatic?.delivery;
    return delivery ? await legacyDeliveryRetention(payload.scope.repositoryRoot, delivery) : null;
  } catch {
    return "uncertain";
  }
}

async function collectProject(project, report, now, preIndex, checks) {
  const locks = await entries(join(project, reviewFolders.locks));
  if (locks.some((name) => !name.endsWith(".lock.lease"))) {
    report.retained.locked++;
    return true;
  }
  const { groups, states, foreign } = await collectReviewInventory(project);
  report.retained.uncertain += foreign;
  const expired = [];
  const previous = await notices(project);
  const interrupted = new Map(previous.filter((item) => item.state).map((item) => [item.state, item]));
  const staleStates = [];
  let pinned = foreign > 0;
  for (const { name, path } of states) {
    const state = await record(path);
    const group = groups.get(name);
    const current = group?.find((item) => item.id === state.requestId);
    if (!current) {
      // The current packet is removed last in its group. Only finish the exact
      // state whose deletion was committed before an interrupted sweep.
      const notice = interrupted.get(name);
      if (group || !notice || notice.id !== state.requestId || notice.digest !== hash(JSON.stringify(state))) {
        throw new Error("Missing current review");
      }
      staleStates.push(path);
      continue;
    }
    groups.delete(name);
    const activity = reviewActivity(state);
    const protectedPackets = checks?.get(current.stateKey) ?? checks?.get(undefined);
    // Preserve the state anchor while a handoff owns any packet in this group.
    const reason = protectedPackets
      ? "handoff"
      : await retentionReason(project, state, current, activity, now - WEEK, preIndex);
    if (reason) {
      pinned = true;
      report.retained[reason]++;
      if (checks?.has(undefined) || protectedPackets?.has(undefined)) continue;
      if (!activity || activity.assessing || activity.checkpoint || reason === "uncertain" || reason === "checkpoint")
        continue;
    }
    let retainAnchor = Boolean(reason);
    for (const item of group) {
      if (item === current || (reason && activity.keep.has(item.id)) || protectedPackets?.has(item.id)) continue;
      const protection = preIndex && (await packetRetention(project, item, preIndex));
      if (protection) {
        pinned = true;
        retainAnchor = true;
        report.retained[protection]++;
      } else {
        expired.push(item);
      }
    }
    if (!retainAnchor) {
      staleStates.push(path);
      expired.push({ ...current, digest: hash(JSON.stringify(state)) });
    }
  }
  // An interrupted first publication has no state to establish ownership.
  // Preserve that group without preventing cleanup of independent checks.
  if (groups.size) {
    report.retained.uncertain += groups.size;
    pinned = true;
  }
  for (const item of expired) {
    await owned(item.path, false);
    if (item.archive) await owned(item.archive, false);
  }

  const noticePath = join(project, "expired.json");
  const recent = previous.filter((item) => item.at > now - WEEK).map(({ id, at }) => ({ id, at }));
  const trim = recent.length !== previous.length || interrupted.size || recent.length > MAX_NOTICES;
  if (expired.length) {
    // Keep all dispositions until every unlink finishes, even for large sweeps.
    const pending = expired.map(({ id, state, digest }) => (digest ? { id, at: now, state, digest } : { id, at: now }));
    await atomicJson(noticePath, previous.concat(pending));
    for (const { id } of expired) recent.push({ id, at: now });
  }
  for (const item of expired) {
    for (const path of item.archive ? [item.archive, item.path] : [item.path]) {
      const info = await owned(path, false);
      await unlink(path);
      report.payloadBytes += info.size;
    }
    report.expired++;
  }
  for (const path of staleStates) await unlink(path);
  if (expired.length || trim) await atomicJson(noticePath, recent.slice(-MAX_NOTICES));
  return pinned;
}

export function reviewCounts() {
  return {
    expired: 0,
    payloadBytes: 0,
    retained: { locked: 0, assessment: 0, checkpoint: 0, handoff: 0, pending: 0, recent: 0, uncertain: 0 },
  };
}

export async function collectReviews(directory, pins, now, preIndex) {
  const protectedChecks = new Map();
  for (const { checkout, checks } of pins) {
    const namespace = hash(checkout);
    if (!protectedChecks.has(namespace)) protectedChecks.set(namespace, new Map());
    const group = protectedChecks.get(namespace);
    // Older records identified only the checkout or check, not the packet.
    for (const check of checks ?? [undefined]) {
      const id = typeof check === "string" ? check : check?.id;
      if (!group.has(id)) group.set(id, new Set());
      group.get(id).add(check?.requestId);
    }
  }
  const report = reviewCounts();
  let pinned = false;
  for (const namespace of await entries(directory)) {
    const project = join(directory, namespace);
    try {
      if (!HASH.test(namespace)) throw new Error("Unknown checkout");
      await owned(project, true);
      if (await collectProject(project, report, now, preIndex, protectedChecks.get(namespace))) {
        pinned = true;
      }
    } catch {
      report.retained.uncertain++;
      pinned = true;
    }
  }
  return { pinned, ...report };
}
