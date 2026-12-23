import { createHash } from "node:crypto";
import { lstat, readFile, readdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const WEEK = 7 * 24 * 60 * 60 * 1000;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const MAX_NOTICES = 128;

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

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

export async function protectedCheckouts() {
  const root = join(tmpdir(), `omp-verifier-deliveries-${process.getuid()}`);
  const protectedRoots = new Set();
  for (const id of await entries(root)) {
    if (!UUID.test(id)) continue;
    const directory = join(root, id);
    await owned(directory, true);
    const handoff = await record(join(directory, "handoff.json"));
    if (handoff.id !== id || typeof handoff.originalRoot !== "string") throw new Error("Unknown handoff ownership");
    if (["RELEASED", "CANCELLED"].includes(handoff.status)) continue;
    protectedRoots.add(hash(handoff.originalRoot));
    protectedRoots.add(hash(join(directory, "checkout")));
    if (handoff.verification) protectedRoots.add(hash(handoff.verification.checkout.path));
  }
  return protectedRoots;
}

function requestIdentity(name) {
  const [encoded, id, suffix, ...rest] = name.split(".");
  const key = Buffer.from(encoded, "base64url");
  if (
    key.toString("base64url") !== encoded ||
    !UUID.test(id) ||
    suffix !== "json" ||
    rest.length ||
    !/^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*(?:\0[a-f0-9]{64})?$/.test(key.toString())
  ) {
    throw new Error("Unknown review identity");
  }
  return { name, id, check: key.toString().split("\0")[0], state: `${hash(key)}.json` };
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
  if (!HASH.test(namespace) || !UUID.test(id)) return;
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

async function retentionReason(project, state, request, cutoff) {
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
    payload.scope.repositoryRoot.includes(`/omp-verifier-deliveries-${process.getuid()}/`) &&
    !payload.scope.repositoryRoot.startsWith(`${tmpdir()}/`)
  )
    return "uncertain";
  return null;
}

async function collectProject(project, report, now, atomicJson) {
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
    const request = requestIdentity(name);
    if (!groups.has(request.state)) groups.set(request.state, []);
    groups.get(request.state).push(request);
  }
  const archives = new Set(await entries(history));
  const expired = [];
  const staleStates = [];
  let pinned = false;
  for (const name of await entries(states)) {
    const path = join(states, name);
    const state = await record(path);
    const group = groups.get(name);
    const current = group?.find((item) => item.id === state.requestId);
    if (!current) throw new Error("Missing current review");
    groups.delete(name);
    const reason = await retentionReason(project, state, current, now - WEEK);
    if (reason) {
      pinned = true;
      report.retained[reason]++;
      if (reason === "uncertain" || reason === "assessment" || reason === "checkpoint") continue;
      // Keep the same bounded predecessor window diagnostics can actually follow.
      const keep = new Set((state.reviewHistory?.predecessors ?? []).slice(0, 8).map((item) => item.requestId));
      keep.add(state.diagnostics.previousRequestId);
      for (const item of group) {
        if (item !== current && !keep.has(item.id)) expired.push(item);
      }
    } else {
      staleStates.push(path);
      expired.push(...group.filter((item) => item !== current), current);
    }
  }
  if (groups.size) throw new Error("Review without an owning state");
  for (const name of archives) {
    await owned(join(requests, name), false);
    await owned(join(history, name), false);
  }

  const previous = await notices(project);
  const recent = previous.filter((item) => item.at > now - WEEK);
  if (expired.length || recent.length !== previous.length) {
    for (const item of expired) recent.push({ id: item.id, at: now });
    // Publish expiry before removing any evidence or releasing a generation pin.
    await atomicJson(join(project, "expired.json"), recent.slice(-MAX_NOTICES));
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
  return pinned;
}

export async function collectReviews(directory, protectedRoots, report, now, atomicJson) {
  let pinned = false;
  for (const namespace of await entries(directory)) {
    const project = join(directory, namespace);
    try {
      if (!HASH.test(namespace)) throw new Error("Unknown checkout");
      await owned(project, true);
      if (protectedRoots.has(namespace)) {
        report.retained.handoff++;
        pinned = true;
      } else if (await collectProject(project, report, now, atomicJson)) {
        pinned = true;
      }
    } catch {
      report.retained.uncertain++;
      pinned = true;
    }
  }
  return pinned;
}
