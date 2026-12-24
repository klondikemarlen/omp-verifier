import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

export const MAX_PREDECESSORS = 8;
export const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export const reviewFolders = Object.freeze({
  requests: "requests",
  history: "history",
  states: "states",
  locks: "locks",
});

export function reviewArtifact(directory, stateKey, requestId) {
  return join(directory, requestFileName(stateKey, requestId));
}

export async function writeReview(path, contents) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
  try {
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

// Only the lease-free collector may retire unpublished writes. Foreign
// artifacts are never deletion candidates, even if they end in .tmp.
async function collectReviewEntries(directory, isState = false) {
  let info;
  try {
    info = await lstat(directory);
  } catch (error) {
    if (error.code === "ENOENT") return { committed: [], foreign: 0 };
    throw error;
  }
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw new Error("Unknown review directory");
  const committed = [];
  let foreign = 0;
  for (const name of await readdir(directory)) {
    const temporary = name.match(/^(.+\.json)\.([^.]+)\.tmp$/);
    const target = temporary?.[1] ?? name;
    const valid = isState ? /^[a-f0-9]{64}\.json$/.test(target) : requestIdentity(target);
    if (!valid || (temporary && !REQUEST_ID.test(temporary[2]))) {
      foreign++;
      continue;
    }
    if (!temporary) {
      committed.push({ name, path: join(directory, name), identity: valid });
      continue;
    }
    const path = join(directory, name);
    const file = await lstat(path);
    if (!file.isFile() || file.uid !== process.getuid() || file.mode & 0o077 || file.nlink !== 1)
      throw new Error("Unknown review staging file");
    await unlink(path);
  }
  return { committed, foreign };
}

export async function collectReviewInventory(project) {
  const packets = await collectReviewEntries(join(project, reviewFolders.requests));
  const snapshots = await collectReviewEntries(join(project, reviewFolders.states), true);
  const history = await collectReviewEntries(join(project, reviewFolders.history));
  const archives = new Map(history.committed.map(({ name, path }) => [name, path]));
  const groups = new Map();
  for (const { name, path, identity } of packets.committed) {
    const state = basename(statePath(project, identity.stateKey));
    if (!groups.has(state)) groups.set(state, []);
    groups.get(state).push({
      path,
      state,
      archive: archives.get(name),
      check: identity.checkId,
      stateKey: identity.stateKey,
      id: identity.requestId,
    });
    archives.delete(name);
  }
  // A lone archive has no packet proving ownership. Preserve it independently.
  const foreign = packets.foreign + snapshots.foreign + history.foreign + archives.size;
  return { groups, states: snapshots.committed, foreign };
}

export function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function repositoryFileStateKey(checkId, path) {
  return `${checkId}\0${hash(path)}`;
}

export function initialReviewState(stored, contents, reviewHistory, oneShotAssessment) {
  return {
    requestId: stored.payload.requestId,
    requestHash: hash(contents),
    consumed: false,
    ...(reviewHistory ? { reviewHistory } : {}),
    ...(oneShotAssessment ? { oneShotAssessment, requiresReviewDelivery: true } : {}),
    diagnostics: { ...stored.diagnostics, coordinatorMs: 0, operations: 0 },
  };
}

export function decodeReview(contents, state, checkId, requestId, stateKey) {
  if (hash(contents) !== state.requestHash) throw new Error("semantic request file was tampered with");
  return decodePacket(contents, checkId, requestId, stateKey);
}

export function decodePacket(contents, checkId, requestId, stateKey) {
  let stored;
  try {
    stored = JSON.parse(contents.toString("utf8"));
  } catch {
    throw new Error("semantic request file is not valid JSON");
  }
  if (stored?.payload?.requestId !== requestId || stored?.payload?.check?.id !== checkId) {
    throw new Error("semantic request identity does not match its cache entry");
  }
  if (stateKey !== checkId) {
    const paths = stored.payload.scope.changedPaths;
    if (paths.length !== 1 || stateKey !== repositoryFileStateKey(checkId, paths[0])) {
      throw new Error("semantic request file does not match its repository file scope");
    }
  }
  return stored;
}

export function reviewActivity(state) {
  const last = state.diagnostics?.lastOperationAt ?? state.diagnostics?.createdAt;
  if (
    typeof state.consumed !== "boolean" ||
    !/^[a-f0-9]{64}$/.test(state.requestHash) ||
    !Number.isSafeInteger(last) ||
    last <= 0
  )
    return;
  const predecessors = (state.reviewHistory?.predecessors ?? []).slice(0, MAX_PREDECESSORS);
  const keep = new Set(predecessors.map((item) => item.requestId));
  keep.add(state.diagnostics.previousRequestId);
  return {
    last,
    keep,
    completed: state.consumed,
    assessing: Boolean(state.oneShotAssessment),
    checkpoint: !state.consumed && Boolean(state.batchAssessments || state.batchPagePresentations),
  };
}

export function statePath(cacheDirectory, stateKey) {
  return join(cacheDirectory, reviewFolders.states, `${hash(stateKey)}.json`);
}

export function requestFileName(stateKey, requestId) {
  return `${Buffer.from(stateKey).toString("base64url")}.${requestId}.json`;
}

export function requestIdentity(requestPath) {
  const name = basename(requestPath);
  const match = name.match(/^([A-Za-z0-9_-]+)\.([^.]+)\.json$/);
  if (!match || !REQUEST_ID.test(match[2])) return null;
  const stateKey = Buffer.from(match[1], "base64url").toString("utf8");
  const identity = stateKey.match(/^([a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*)(?:\0[a-f0-9]{64})?$/);
  if (!identity || requestFileName(stateKey, match[2]) !== name) return null;
  return { checkId: identity[1], stateKey, requestId: match[2] };
}
