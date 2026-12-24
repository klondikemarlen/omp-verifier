import {
  collectReviewEntries,
  decodeReview,
  hash,
  reviewActivity,
  REQUEST_ID,
  requestIdentity,
  statePath,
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
  const path = join(project, "requests", request.name);
  await owned(path, false);
  const bytes = await readFile(path);
  const { payload } = decodeReview(bytes, state, request.check, request.id, request.stateKey);
  if (payload.generation?.id !== basename(dirname(project)) || hash(payload.scope.repositoryRoot) !== basename(project))
    return "uncertain";
  if (!activity.completed && payload.continuation) return "checkpoint";
  if (preIndex && payload.scope.automatic?.delivery) {
    return legacyDeliveryRetention(payload.scope.repositoryRoot, payload.scope.automatic.delivery);
  }
  return null;
}

async function collectProject(project, report, now, preIndex, checks) {
  const requests = join(project, "requests");
  const states = join(project, "states");
  const history = join(project, "history");
  const locks = await entries(join(project, "locks"));
  if (locks.some((name) => !name.endsWith(".lock.lease"))) {
    report.retained.locked++;
    return true;
  }
  const packets = await collectReviewEntries(requests);
  const snapshots = await collectReviewEntries(states);
  const historical = await collectReviewEntries(history);
  const foreign = packets.foreign + snapshots.foreign + historical.foreign;
  report.retained.uncertain += foreign;
  const groups = new Map();
  for (const name of packets.committed) {
    const identity = requestIdentity(name);
    const request = {
      name,
      check: identity.checkId,
      stateKey: identity.stateKey,
      id: identity.requestId,
      state: basename(statePath(project, identity.stateKey)),
    };
    if (!groups.has(request.state)) groups.set(request.state, []);
    groups.get(request.state).push(request);
  }
  const archives = new Set(historical.committed);
  const expired = [];
  const previous = await notices(project);
  const interrupted = new Map(previous.filter((item) => item.state).map((item) => [item.state, item]));
  const staleStates = [];
  let pinned = foreign > 0;
  for (const name of snapshots.committed) {
    const path = join(states, name);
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
    const protectedCheck = checks?.has(current.stateKey) || checks?.has(undefined);
    const reason = protectedCheck
      ? "handoff"
      : await retentionReason(project, state, current, activity, now - WEEK, preIndex);
    if (reason) {
      pinned = true;
      report.retained[reason]++;
      if (!activity || activity.assessing || activity.checkpoint || reason === "uncertain" || reason === "checkpoint")
        continue;
      // Keep the same bounded predecessor window diagnostics can actually follow.
      const { keep } = activity;
      for (const item of group) {
        if (item !== current && !keep.has(item.id)) expired.push(item);
      }
    } else {
      staleStates.push(path);
      for (const item of group) {
        if (item !== current) expired.push(item);
      }
      expired.push({ ...current, digest: hash(JSON.stringify(state)) });
    }
  }
  // An interrupted first publication has no state to establish ownership.
  // Preserve that group without preventing cleanup of independent checks.
  if (groups.size) {
    report.retained.uncertain += groups.size;
    pinned = true;
  }
  for (const name of archives) {
    await owned(join(requests, name), false);
    await owned(join(history, name), false);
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
    for (const directory of archives.has(item.name) ? [history, requests] : [requests]) {
      const path = join(directory, item.name);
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
    if (!protectedChecks.has(namespace)) protectedChecks.set(namespace, new Set());
    const group = protectedChecks.get(namespace);
    // Older records did not identify individual checks.
    for (const check of checks ?? [undefined]) group.add(check);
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
