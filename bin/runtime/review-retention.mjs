import { hash, MAX_PREDECESSORS, REQUEST_ID, requestIdentity, statePath } from "./review-storage.mjs";
import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import { legacyDeliveryPinned } from "./delivery-handoff-store.mjs";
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

export function protectedCheckouts(roots) {
  return new Set(Array.from(roots, hash));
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

async function retentionReason(project, state, request, cutoff, legacyPin) {
  if (typeof state.consumed !== "boolean" || !HASH.test(state.requestHash)) return "uncertain";
  if (state.oneShotAssessment) return "assessment";
  if (!state.consumed && (state.batchAssessments || state.batchPagePresentations)) return "checkpoint";
  const last = state.diagnostics?.lastOperationAt ?? state.diagnostics?.createdAt;
  if (!Number.isSafeInteger(last) || last <= 0) return "uncertain";
  if (last > cutoff) return state.consumed ? "recent" : "pending";

  // Read evidence only for expiry candidates. Continuations may not have submitted their first batch yet.
  const path = join(project, "requests", request.name);
  await owned(path, false);
  const bytes = await readFile(path);
  if (hash(bytes) !== state.requestHash) return "uncertain";
  const { payload } = JSON.parse(bytes);
  if (
    payload.requestId !== request.id ||
    payload.check?.id !== request.check ||
    payload.generation?.id !== basename(dirname(project)) ||
    hash(payload.scope.repositoryRoot) !== basename(project)
  )
    return "uncertain";
  if (!state.consumed && payload.continuation) return "checkpoint";
  if (
    legacyPin &&
    payload.scope.automatic?.delivery?.reviewScope === "final" &&
    (await legacyPin(payload.scope.repositoryRoot))
  ) {
    return "handoff";
  }
  return null;
}

async function collectProject(project, report, now, atomicJson, indexedHandoffs) {
  let legacyPinned;
  const legacyPin = indexedHandoffs ? undefined : (checkout) => (legacyPinned ??= legacyDeliveryPinned(checkout));
  const requests = join(project, "requests");
  const states = join(project, "states");
  const history = join(project, "history");
  const locks = await entries(join(project, "locks"));
  if (locks.some((name) => !name.endsWith(".lock.lease"))) {
    report.retained.locked++;
    return true;
  }
  const groups = new Map();
  for (const name of await entries(requests)) {
    const identity = requestIdentity(name);
    if (!identity) throw new Error("Unknown review identity");
    const request = {
      name,
      check: identity.checkId,
      id: identity.requestId,
      state: basename(statePath(project, identity.stateKey)),
    };
    if (!groups.has(request.state)) groups.set(request.state, []);
    groups.get(request.state).push(request);
  }
  const archives = new Set(await entries(history));
  const expired = [];
  const previous = await notices(project);
  const interrupted = new Map(previous.filter((item) => item.state).map((item) => [item.state, item]));
  const staleStates = [];
  let pinned = false;
  for (const name of await entries(states)) {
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
    const reason = await retentionReason(project, state, current, now - WEEK, legacyPin);
    if (reason) {
      pinned = true;
      report.retained[reason]++;
      if (reason === "uncertain" || reason === "assessment" || reason === "checkpoint") continue;
      // Keep the same bounded predecessor window diagnostics can actually follow.
      const keep = new Set(
        (state.reviewHistory?.predecessors ?? []).slice(0, MAX_PREDECESSORS).map((item) => item.requestId),
      );
      keep.add(state.diagnostics.previousRequestId);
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

export async function collectReviews(directory, protectedRoots, now, atomicJson, indexedHandoffs) {
  const report = reviewCounts();
  let pinned = false;
  for (const namespace of await entries(directory)) {
    const project = join(directory, namespace);
    try {
      if (!HASH.test(namespace)) throw new Error("Unknown checkout");
      await owned(project, true);
      if (
        protectedRoots.has(namespace) &&
        ((await entries(join(project, "requests"))).length || (await entries(join(project, "states"))).length)
      ) {
        report.retained.handoff++;
        pinned = true;
      } else if (await collectProject(project, report, now, atomicJson, indexedHandoffs)) {
        pinned = true;
      }
    } catch {
      report.retained.uncertain++;
      pinned = true;
    }
  }
  return { pinned, ...report };
}
