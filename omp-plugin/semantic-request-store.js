import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { claimOperationLock, hasActiveRequestLease } from "#root/omp-plugin/file-lease.js";
import { MissingSemanticRequestState } from "#root/omp-plugin/semantic-request-errors.js";
import { saveTimingAssessment } from "#root/omp-plugin/timing-history.js";

const execFileAsync = promisify(execFile);
const LEGACY_CACHE_DIRECTORY = resolve(tmpdir(), `omp-verifier-semantic-${process.getuid?.() ?? "user"}`);
const CACHE_DIRECTORY = process.env.OMP_VERIFIER_SEMANTIC_CACHE || LEGACY_CACHE_DIRECTORY;
export const GENERATION = process.env.OMP_VERIFIER_GENERATION
  ? JSON.parse(process.env.OMP_VERIFIER_GENERATION)
  : undefined;
const LOCK_WAIT_MS = 15_000;
const MAX_CACHED_REQUESTS = 100;
const MAX_CACHED_CHECKS = 200;
const RETAINED_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const RETAINED_READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_RETAINED_RECORD_BYTES = 64 * 1024 * 1024;

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function projectCacheDirectory(repositoryRoot) {
  return join(CACHE_DIRECTORY, hash(repositoryRoot));
}

export function repositoryFileStateKey(checkId, path) {
  return `${checkId}\0${hash(path)}`;
}

function statePath(cacheDirectory, stateKey) {
  return join(cacheDirectory, "states", `${hash(stateKey)}.json`);
}

function lockPath(cacheDirectory, stateKey) {
  return join(cacheDirectory, "locks", `${hash(stateKey)}.lock`);
}

function requestFileName(stateKey, requestId) {
  return `${Buffer.from(stateKey).toString("base64url")}.${requestId}.json`;
}

export function storedRequestPath(cacheDirectory, stateKey, requestId) {
  return join(cacheDirectory, "requests", requestFileName(stateKey, requestId));
}

export class InvalidSemanticRequestFilename extends Error {
  constructor() {
    super("Invalid review request filename.");
  }
}

function identityFromRequestPath(requestPath) {
  const match = basename(requestPath).match(/^([A-Za-z0-9_-]+)\.([0-9a-f-]{36})\.json$/);
  if (!match) {
    throw new InvalidSemanticRequestFilename();
  }

  const stateKey = Buffer.from(match[1], "base64url").toString("utf8");
  const identity = stateKey.match(/^([a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*)(?:\0[a-f0-9]{64})?$/);
  if (!identity || requestFileName(stateKey, match[2]) !== basename(requestPath)) {
    throw new InvalidSemanticRequestFilename();
  }

  return { checkId: identity[1], stateKey, requestId: match[2] };
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function atomicWrite(filePath, contents) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

export function writeCurrentState(cacheDirectory, stateKey, state) {
  return atomicWrite(statePath(cacheDirectory, stateKey), JSON.stringify(state));
}

export async function withCheckLock(cacheDirectory, stateKey, callback, { recordTiming = true } = {}) {
  const locksDirectory = join(cacheDirectory, "locks");
  await ensurePrivateDirectory(locksDirectory);
  const filePath = lockPath(cacheDirectory, stateKey);
  const release = await claimOperationLock(
    filePath,
    LOCK_WAIT_MS,
    `semantic request state is busy: ${filePath}; finish its owner operation`,
  );

  let completedAssessment;
  try {
    if (!recordTiming) return await callback();
    const operationStartedAt = performance.now();
    const operationStartedWall = Date.now();
    const result = await callback();
    const state = await readCurrentState(cacheDirectory, stateKey);
    if (state?.diagnostics && state.diagnostics.completedAt === undefined) {
      const now = Date.now();
      const diagnostics = state.diagnostics;
      // A renewal starts a new clock; do not charge its predecessor's work twice.
      const elapsed = performance.now() - operationStartedAt;
      const requestElapsed = Math.max(0, now - Math.max(operationStartedWall, diagnostics.createdAt));
      diagnostics.coordinatorMs += Math.min(elapsed, requestElapsed);
      diagnostics.operations += 1;
      diagnostics.lastOperationAt = now;
      if (state.consumed) diagnostics.completedAt = now;
      await writeCurrentState(cacheDirectory, stateKey, state);
      if (state.consumed) {
        // Only accepted terminal results close a timing interval. Rejected
        // assessments also return BLOCKED but do not consume the request.
        completedAssessment = {
          requestId: state.requestId,
          status: state.finalResult.status,
          completedAt: now,
        };
      }
    }
    return result;
  } finally {
    await release();
    if (completedAssessment) {
      // History retention must not hold up another operation on the check lock.
      await saveTimingAssessment(completedAssessment).catch(() => {});
    }
  }
}

async function currentRepositoryRoot(cwd) {
  let resolvedCwd = await realpath(cwd);
  try {
    const { stdout } = await execFileAsync("git", ["-C", resolvedCwd, "rev-parse", "--show-toplevel"], {
      maxBuffer: 4_000_000,
    });
    resolvedCwd = await realpath(stdout.trim());
  } catch {
    // Non-git projects use the supplied working directory as their root.
  }
  return resolvedCwd;
}

export async function createRetainedSemanticStore(cwd, runtimeRoot) {
  const repositoryRoot = await currentRepositoryRoot(cwd);
  const checkoutNamespace = hash(repositoryRoot);

  return async (generation) => {
    const directories = retainedCacheDirectories(generation, runtimeRoot);
    if (!directories) return null;

    directories.push(join(directories.at(-1), checkoutNamespace));
    for (const directory of directories) {
      if (!(await isPrivateDirectory(directory))) return null;
    }

    const cacheDirectory = directories.at(-1);
    const [requests, states, history] = await Promise.all(
      ["requests", "states", "history"].map(async (name) => {
        const directory = join(cacheDirectory, name);
        return (await isPrivateDirectory(directory)) ? directory : null;
      }),
    );

    return {
      repositoryRoot,
      readState(checkId) {
        if (!states) return null;

        return readRetainedRecord(statePath(cacheDirectory, checkId));
      },
      readRequest(checkId, requestId, requestHash) {
        if (!requests || !RETAINED_UUID.test(requestId)) return null;

        return readRetainedRecord(join(requests, requestFileName(checkId, requestId)), requestHash);
      },
      async hasAssessmentLease(checkId, state) {
        const owner = state.oneShotAssessment;
        const requestId = owner?.leaseRequestId ?? state.requestId;
        if (!requests || !owner || !RETAINED_UUID.test(requestId)) return false;

        return hasActiveRequestLease(storedRequestPath(cacheDirectory, checkId, requestId), owner);
      },
      readArchive(checkId, requestId) {
        if (!history || !RETAINED_UUID.test(requestId)) return null;

        return readRetainedRecord(join(history, requestFileName(checkId, requestId)));
      },
    };
  };
}

function retainedCacheDirectories(generation, runtimeRoot) {
  if (generation === null) {
    return [resolve(GENERATION ? LEGACY_CACHE_DIRECTORY : CACHE_DIRECTORY)];
  }
  if (!RETAINED_UUID.test(generation)) return null;

  const root = resolve(runtimeRoot);
  const reviews = join(root, "reviews");
  const generationCache = join(reviews, generation);
  if (generation === GENERATION?.id && resolve(CACHE_DIRECTORY) !== generationCache) {
    return [resolve(CACHE_DIRECTORY)];
  }
  return [root, reviews, generationCache];
}

function isPrivate(info) {
  return (!process.getuid || info.uid === process.getuid()) && (info.mode & 0o077) === 0;
}

async function isPrivateDirectory(path) {
  const info = await lstat(path).catch(() => null);
  return info?.isDirectory() && isPrivate(info);
}

async function readRetainedRecord(path, expectedHash) {
  const handle = await open(path, RETAINED_READ_FLAGS).catch(() => null);
  if (!handle) return null;

  try {
    const info = await handle.stat();
    if (!info.isFile() || !isPrivate(info) || info.size > MAX_RETAINED_RECORD_BYTES) {
      return null;
    }

    const contents = await handle.readFile();
    if (expectedHash !== undefined && hash(contents) !== expectedHash) {
      return null;
    }
    return JSON.parse(contents.toString("utf8"));
  } catch {
    // A missing, unreadable or malformed old record contributes no metadata.
    return null;
  } finally {
    await handle.close();
  }
}

export async function selectedRequestPath(cwd, checkId, requestId, repositoryFilePath) {
  const root = await currentRepositoryRoot(cwd);
  const cacheDirectory = projectCacheDirectory(root);
  if (repositoryFilePath !== undefined) {
    const stateKey = repositoryFileStateKey(checkId, repositoryFilePath);
    return storedRequestPath(cacheDirectory, stateKey, requestId);
  }

  const ordinaryPath = storedRequestPath(cacheDirectory, checkId, requestId);
  if (!RETAINED_UUID.test(requestId)) return ordinaryPath;
  const ordinaryRequest = await lstat(ordinaryPath).catch((error) => {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  });
  if (ordinaryRequest) return ordinaryPath;

  const requestsDirectory = dirname(ordinaryPath);
  const entries = await readdir(requestsDirectory, { withFileTypes: true }).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  let selectedPath;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(`.${requestId}.json`)) continue;

    const identity = identityFromRequestPath(entry.name);
    if (identity.checkId !== checkId) continue;
    if (selectedPath) throw new Error("ambiguous semantic request UUID in this checkout");

    selectedPath = join(requestsDirectory, entry.name);
  }

  return selectedPath ?? ordinaryPath;
}

export async function loadRequestForOperation({ cwd, requestPath }) {
  const repositoryRoot = await currentRepositoryRoot(cwd);
  const cacheDirectory = projectCacheDirectory(repositoryRoot);
  const requestsDirectory = join(cacheDirectory, "requests");
  const absoluteRequestPath = resolve(cwd, requestPath);
  if (dirname(absoluteRequestPath) !== requestsDirectory) {
    throw new Error("request file is outside this project's private semantic request cache");
  }
  const identity = identityFromRequestPath(absoluteRequestPath);
  return { repositoryRoot, cacheDirectory, absoluteRequestPath, ...identity };
}

async function pruneDirectory(directory, maximumEntries) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;

    const filePath = join(directory, entry.name);
    try {
      files.push({ path: filePath, modifiedAt: (await stat(filePath)).mtimeMs });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  if (files.length <= maximumEntries) return;

  files.sort((left, right) => right.modifiedAt - left.modifiedAt);
  await Promise.all(files.slice(maximumEntries).map((file) => rm(file.path, { force: true })));
}

export async function requestCacheRoot(repositoryRoot) {
  const cacheDirectory = projectCacheDirectory(repositoryRoot);
  await ensurePrivateDirectory(cacheDirectory);
  const requestsDirectory = join(cacheDirectory, "requests");
  const statesDirectory = join(cacheDirectory, "states");
  await ensurePrivateDirectory(requestsDirectory);
  await ensurePrivateDirectory(statesDirectory);
  // Generation collection needs every pending state, including quiet projects.
  // Legacy caches retain their existing bounded retention policy.
  if (!GENERATION) {
    await pruneDirectory(requestsDirectory, MAX_CACHED_REQUESTS);
    await pruneDirectory(statesDirectory, MAX_CACHED_CHECKS);
  }
  return cacheDirectory;
}

export async function readCurrentState(cacheDirectory, stateKey) {
  try {
    return JSON.parse(await readFile(statePath(cacheDirectory, stateKey), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(`could not read semantic request state: ${error.message}`, { cause: error });
  }
}

export async function readRequiredCurrentState(cacheDirectory, stateKey) {
  const state = await readCurrentState(cacheDirectory, stateKey);
  if (!state) {
    throw new MissingSemanticRequestState();
  }

  return state;
}

export async function readStoredRequest(
  cacheDirectory,
  checkId,
  requestId,
  { requireCurrent = true, observedState, stateKey = checkId } = {},
) {
  const currentState = observedState ?? (await readRequiredCurrentState(cacheDirectory, stateKey));
  if (requireCurrent && currentState.requestId !== requestId) {
    throw new Error("semantic request has been superseded");
  }
  if (requireCurrent && currentState.consumed) throw new Error("semantic request has already been consumed");

  const requestPath = storedRequestPath(cacheDirectory, stateKey, requestId);
  let contents;
  try {
    contents = await readFile(requestPath);
  } catch (error) {
    throw new Error(`semantic request file is unavailable: ${error.message}`, { cause: error });
  }
  if (hash(contents) !== currentState.requestHash) throw new Error("semantic request file was tampered with");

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
  return { requestPath, currentState, stored };
}

export async function previousRequest(cacheDirectory, checkId, stateKey = checkId) {
  const currentState = await readCurrentState(cacheDirectory, stateKey).catch(() => undefined);
  if (!currentState?.requestId) {
    return undefined;
  }

  try {
    return await readStoredRequest(cacheDirectory, checkId, currentState.requestId, {
      requireCurrent: false,
      observedState: currentState,
      stateKey,
    });
  } catch {
    // The capture cannot be reused, but the state may still contain lineage.
    return { currentState };
  }
}

export async function persistRequest(
  cacheDirectory,
  stateKey,
  stored,
  { previousResult, reviewHistory, oneShotAssessment },
) {
  const { requestId } = stored.payload;
  const requestPath = storedRequestPath(cacheDirectory, stateKey, requestId);
  const requestContents = JSON.stringify(stored);
  await atomicWrite(requestPath, requestContents);
  const state = {
    requestId,
    requestHash: hash(requestContents),
    consumed: false,
    ...(reviewHistory ? { reviewHistory } : {}),
    ...(oneShotAssessment ? { oneShotAssessment, requiresReviewDelivery: true } : {}),
    diagnostics: {
      ...stored.diagnostics,
      coordinatorMs: 0,
      operations: 0,
    },
  };
  if (previousResult) {
    const historyDirectory = join(cacheDirectory, "history");
    await ensurePrivateDirectory(historyDirectory);
    if (!GENERATION) {
      await pruneDirectory(historyDirectory, MAX_CACHED_REQUESTS);
    }
    const previousRequestId = previousResult.evaluation.requestId;
    const historyPath = join(historyDirectory, requestFileName(stateKey, previousRequestId));
    await atomicWrite(
      historyPath,
      JSON.stringify({
        result: previousResult,
        supersededBy: requestId,
        reason: stored.diagnostics.renewalReason,
      }),
    );
  }
  await writeCurrentState(cacheDirectory, stateKey, state);
  return requestPath;
}

export async function readHistoricalRequest({ cacheDirectory, stateKey, requestId }) {
  const historyPath = join(cacheDirectory, "history", requestFileName(stateKey, requestId));
  let contents;
  try {
    contents = await readFile(historyPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  return JSON.parse(contents);
}
