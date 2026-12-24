import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { privateDirectory } from "./private-directory.mjs";
import { withStorageLock } from "./storage-lock.mjs";
import { legacyGenerationDirectory, withRuntimeLock } from "./generation-store.mjs";
import { atomicJson } from "./json-file.mjs";
import { validateRecordedBlockers } from "./delivery-verification.mjs";

const execute = promisify(execFile);
const PIN_PREFIX = "refs/omp-verifier/deliveries/";

export function pinRef(id) {
  return PIN_PREFIX + id;
}

// Before the profile index, the only durable link across temporary directories
// was the Git pin. A failed lookup cannot establish that a delivery was released.
function legacyRepositoryPath(directory, checkout) {
  const key = createHash("sha256").update(checkout).digest("hex");
  return join(directory, `repository-${key}.json`);
}

export async function legacyDeliveryPinned(checkout, generationDirectory) {
  // A detached delivery loses its checkout during disposal. Its sibling
  // handoff record, not a Git process in the removed directory, owns release.
  const directory = dirname(checkout);
  const store = dirname(directory);
  const id = basename(directory);
  if (
    basename(store) === basename(DELIVERY_DIRECTORY) &&
    ID_PATTERN.test(id) &&
    checkout === recoveryCheckout(id, store)
  ) {
    const path = join(directory, "handoff.json");
    await validateHandoffPath(path, store);
    return !terminal(await readHandoff(path, validatePin));
  }
  // Cancellation may outlive the original Git worktree. Keep consulting the
  // same repository, since another delivery can still own a live ref.
  const repository = await readPin(legacyRepositoryPath(generationDirectory, checkout));
  if (repository) {
    const info = await lstat(repository.path, { bigint: true });
    if (!info.isDirectory() || String(info.dev) !== repository.device || String(info.ino) !== repository.inode) {
      throw new Error("Delivery repository location changed");
    }
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const { stdout } = await execute("git", ["for-each-ref", "--count=1", "--format=%(refname)", PIN_PREFIX], {
    cwd: repository?.path ?? checkout,
    env,
    timeout: 5000,
  });
  return Boolean(stdout);
}

const DELIVERY_DIRECTORY = resolve(tmpdir(), `omp-verifier-deliveries-${process.getuid?.() ?? "user"}`);
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function privateEntry(path, directory) {
  const info = await lstat(path);
  if (
    info.isSymbolicLink() ||
    (directory ? !info.isDirectory() : !info.isFile()) ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid && info.uid !== process.getuid()) ||
    (!directory && info.nlink !== 1)
  ) {
    throw new Error(`delivery handoff path is not privately owned: ${path}`);
  }
  if ((await realpath(path)) !== resolve(path)) throw new Error(`delivery handoff path is not canonical: ${path}`);
}

function validIdentityNumber(value) {
  return typeof value === "string" && /^\d+$/.test(value);
}

export function recoveryCheckout(id, store = DELIVERY_DIRECTORY) {
  return join(store, id, "checkout");
}

function validChecks(checks) {
  return checks === undefined || (Array.isArray(checks) && checks.every((id) => typeof id === "string" && id.length));
}

function validateCheckoutPin(verification, record, store) {
  if (verification === undefined) return;

  const checkout = verification?.checkout;
  const recoveredPath = recoveryCheckout(record.id, store);
  if (
    !checkout ||
    (checkout.path !== record.originalRoot && checkout.path !== recoveredPath) ||
    !validIdentityNumber(checkout.device) ||
    !validIdentityNumber(checkout.inode) ||
    !validIdentityNumber(checkout.gitDevice) ||
    !validIdentityNumber(checkout.gitInode) ||
    typeof checkout.gitDirectory !== "string" ||
    !isAbsolute(checkout.gitDirectory) ||
    resolve(checkout.gitDirectory) !== checkout.gitDirectory ||
    !["PENDING", "COMPLETE"].includes(verification.status) ||
    !validChecks(verification.reviewChecks) ||
    typeof verification.generation !== "string" ||
    !/^[a-f0-9]{64}$/.test(verification.generation)
  ) {
    throw new Error("delivery handoff check has an invalid shape or identity");
  }
}

function validateRecord(record, id) {
  validatePin(record, id);
  if (record.verification) validateRecordedBlockers(record.verification.blockers);
}

function validatePin(record, id, store) {
  const validPath = (value) => typeof value === "string" && isAbsolute(value) && resolve(value) === value;
  const validChangedPath = (value) =>
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    !isAbsolute(value) &&
    !value.split("/").some((part) => part === ".." || part === "." || part === "");
  if (
    !record ||
    record.version !== 1 ||
    (record.runtimeOwner !== undefined && !/^[a-f0-9]{64}$/.test(record.runtimeOwner)) ||
    record.id !== id ||
    !validPath(record.originalRoot) ||
    !validPath(record.commonDirectory) ||
    !validIdentityNumber(record.commonDevice) ||
    !validIdentityNumber(record.commonInode) ||
    typeof record.baseCommit !== "string" ||
    !COMMIT_PATTERN.test(record.baseCommit) ||
    typeof record.tipCommit !== "string" ||
    !COMMIT_PATTERN.test(record.tipCommit) ||
    !Array.isArray(record.changedPaths) ||
    !record.changedPaths.every(validChangedPath) ||
    new Set(record.changedPaths).size !== record.changedPaths.length ||
    !["PREPARED", "RECOVERED", "RELEASING", "RELEASED", "CANCELLED"].includes(record.status) ||
    (record.status === "CANCELLED" &&
      (typeof record.cancellationReason !== "string" || !record.cancellationReason.trim())) ||
    (record.status === "RELEASING" && !["RELEASED", "CANCELLED"].includes(record.releaseStatus)) ||
    (record.sourceRemovalStarted !== undefined &&
      (record.status !== "RELEASING" || record.sourceRemovalStarted !== true)) ||
    (record.releaseStatus === "CANCELLED" &&
      (typeof record.cancellationReason !== "string" || !record.cancellationReason.trim()))
  ) {
    throw new Error("delivery handoff record has an invalid shape or identity");
  }
  validateCheckoutPin(record.verification, record, store);
}

async function validateHandoffPath(handoffPath, store = DELIVERY_DIRECTORY) {
  if (
    typeof handoffPath !== "string" ||
    !isAbsolute(handoffPath) ||
    resolve(handoffPath) !== handoffPath ||
    basename(handoffPath) !== "handoff.json" ||
    dirname(dirname(handoffPath)) !== store ||
    !ID_PATTERN.test(basename(dirname(handoffPath)))
  ) {
    throw new Error("delivery handoff must identify its canonical private handoff.json");
  }
  await privateEntry(store, true);
  await privateEntry(dirname(handoffPath), true);
  await privateEntry(handoffPath, false);
}

async function readHandoff(handoffPath, validate) {
  const record = JSON.parse(await readFile(handoffPath, "utf8"));
  validate(record, basename(dirname(handoffPath)), dirname(dirname(handoffPath)));
  return record;
}

function writeRecord(path, record) {
  return writeFile(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" });
}

function checkPin(verification) {
  return {
    generation: verification.generation,
    checkout: verification.checkout.path,
    checks: verification.reviewChecks,
  };
}

async function replaceRecord(directory, destination, value) {
  const temporary = join(directory, `${randomUUID()}.tmp`);
  await writeRecord(temporary, value);
  try {
    await rename(temporary, destination);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

// The profile and temporary store can be on different filesystems. Until
// publication settles, either check may be the last committed one.
async function publishCheck(root, record, previous, commit) {
  const index = join(root, "handoffs");
  await privateDirectory(index);
  const location = join(index, record.id);
  const next = { store: DELIVERY_DIRECTORY, ...checkPin(record.verification) };
  const prior = previous && checkPin(previous);
  await replaceRecord(index, location, { ...next, prior });
  try {
    await commit();
  } catch (error) {
    if (prior) await replaceRecord(index, location, { store: DELIVERY_DIRECTORY, ...prior });
    else await unlink(location);
    throw error;
  }
  if (prior) {
    try {
      await replaceRecord(index, location, next);
    } catch {
      // Already committed. The journal still protects both checks if the
      // temporary store disappears; otherwise the record decides ownership.
    }
  }
}

function terminal(record) {
  return ["RELEASED", "CANCELLED"].includes(record.status);
}

async function readPin(location) {
  try {
    await privateEntry(location, false);
    return JSON.parse(await readFile(location, "utf8"));
  } catch (error) {
    // First publication may have rolled back after enumeration.
    if (error.code !== "ENOENT") throw error;
  }
}

async function closePin(root, record, commit) {
  const { id, verification } = record;
  await withRuntimeLock(root, async () => {
    if (!record.runtimeOwner && verification?.checkout.path === record.originalRoot) {
      const directory = await legacyGenerationDirectory(root, verification.generation);
      if (directory) {
        await atomicJson(legacyRepositoryPath(directory, record.originalRoot), {
          path: record.commonDirectory,
          device: record.commonDevice,
          inode: record.commonInode,
        });
      }
    }
    const location = join(root, "handoffs", id);
    // Disposal has removed the source pin. Publish proof before the final
    // temporary record, even when the index directory is read-only.
    if (await readPin(location)) await replaceRecord(root, join(root, `closed-${id}.json`), { id });
    await commit();
  });
}

// The standalone launcher only scans records. The coordinator supplies its
// operation lease primitive for updates, including intermediate checkpoints.
export async function withHandoff(handoffPath, claimOperationLock, operation) {
  await validateHandoffPath(handoffPath);
  const directory = dirname(handoffPath);
  const release = await claimOperationLock(
    join(directory, "operation.lock"),
    0,
    "delivery handoff operation is busy; preserve its resources until the owner finishes",
  );
  try {
    const record = await readHandoff(handoffPath, validateRecord);
    const root = process.env.OMP_VERIFIER_RUNTIME_ROOT;
    const owner =
      root &&
      createHash("sha256")
        .update(await realpath(root))
        .digest("hex");
    if (record.runtimeOwner && record.runtimeOwner !== owner) {
      throw new Error("Use the verifier profile that checked this delivery handoff");
    }

    // Removal of the durable index commits invalidation. Replay an interrupted
    // temporary write before any caller can reuse the completed result.
    if (
      record.runtimeOwner &&
      record.verification?.status === "COMPLETE" &&
      ["PREPARED", "RECOVERED"].includes(record.status) &&
      !(await readPin(join(root, "handoffs", record.id)))
    ) {
      delete record.verification;
      await save();
    }

    async function recordCheck(verification) {
      if (owner) record.runtimeOwner = owner;
      const previous = record.verification;
      record.verification = verification;
      validateRecord(record, basename(directory));
      if (!root) return commitRecord();
      await publishCheck(root, record, previous, commitRecord);
    }

    async function invalidateCheck() {
      if (root && record.runtimeOwner) {
        await withRuntimeLock(root, () => unlink(join(root, "handoffs", record.id)));
      }
      delete record.verification;
      await save();
    }

    async function save() {
      validateRecord(record, basename(directory));
      if (root && terminal(record)) return closePin(root, record, commitRecord);
      await commitRecord();
    }

    async function commitRecord() {
      await replaceRecord(directory, handoffPath, record);
    }
    return await operation({ record, save, recordCheck, invalidateCheck, checkoutPath: recoveryCheckout(record.id) });
  } finally {
    await release();
  }
}

async function openDeliveryDirectory() {
  try {
    await mkdir(DELIVERY_DIRECTORY, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  await privateEntry(DELIVERY_DIRECTORY, true);
  return open(DELIVERY_DIRECTORY, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
}

const STAGING = ".preparing-";

// Both publication and recovery hold the delivery directory lock. Only the
// final UUID directory can be referenced by a consumer or own a Git pin.
export async function publishDeliveryHandoff(record) {
  if (!ID_PATTERN.test(record.id)) throw new Error("Invalid delivery handoff ID");
  validateRecord(record, record.id);
  return withStorageLock(await openDeliveryDirectory(), () => publish(record));
}

async function publish(record) {
  const staging = join(DELIVERY_DIRECTORY, STAGING + record.id);
  const directory = join(DELIVERY_DIRECTORY, record.id);
  await mkdir(staging, { mode: 0o700 });
  await writeRecord(join(staging, "handoff.json"), record);
  await rename(staging, directory);
  return join(directory, "handoff.json");
}

async function retireUnpublished(directory) {
  await privateEntry(directory, true);
  const path = join(directory, "handoff.json");
  try {
    await privateEntry(path, false);
    await unlink(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await rmdir(directory);
}

export async function collectDeliveryStaging() {
  return withStorageLock(
    await openDeliveryDirectory(),
    async () => {
      for (const id of await readdir(DELIVERY_DIRECTORY)) {
        if (id.startsWith(STAGING) && ID_PATTERN.test(id.slice(STAGING.length))) {
          await retireUnpublished(join(DELIVERY_DIRECTORY, id));
        }
      }
      return true;
    },
    () => false,
  );
}

export async function protectedDeliveryCheckouts(root) {
  const pins = new Map();
  let deferred = 0;
  let inaccessible = 0;
  function pin({ generation, checkout, checks }) {
    if (!pins.has(generation)) pins.set(generation, []);
    pins.get(generation).push({ checkout, checks });
  }

  const index = join(root, "handoffs");
  await privateDirectory(index);
  const receipts = new Set(
    (await readdir(root)).filter(
      (name) => name.startsWith("closed-") && name.endsWith(".json") && ID_PATTERN.test(name.slice(7, -5)),
    ),
  );
  for (const id of await readdir(index)) {
    if (!ID_PATTERN.test(id)) continue;
    const location = join(index, id);
    const entry = await readPin(location);
    if (entry === undefined) continue;
    const { store, generation, checkout, prior } = entry;
    const valid = (key, path) => /^[a-f0-9]{64}$/.test(key) && isAbsolute(path);
    if (
      basename(store) !== basename(DELIVERY_DIRECTORY) ||
      !valid(generation, checkout) ||
      !validChecks(entry.checks) ||
      (prior !== undefined && (!valid(prior.generation, prior.checkout) || !validChecks(prior.checks)))
    ) {
      throw new Error("Invalid delivery pin");
    }
    const name = `closed-${id}.json`;
    const receipt = join(root, name);
    const closed = receipts.delete(name) ? await readPin(receipt) : undefined;
    if (closed === undefined) {
      const path = join(store, id, "handoff.json");
      let record;
      try {
        await validateHandoffPath(path, store);
        record = await readHandoff(path, validatePin);
      } catch (error) {
        // A damaged or missing temporary record is not proof of release.
        // The validated durable journal bounds uncertainty to these checks.
        if (error.code !== "ENOENT") inaccessible++;
        pin(entry);
        if (prior) pin(prior);
        continue;
      }
      if (!terminal(record)) {
        if (record.verification) pin(checkPin(record.verification));
        continue;
      }
    } else if (closed.id !== id) {
      throw new Error("Invalid closed delivery identity");
    }
    // Terminal records own no evidence. Retry housekeeping on the next sweep.
    try {
      await unlink(location);
      if (closed) await unlink(receipt);
    } catch (error) {
      if (error.code !== "ENOENT") deferred++;
    }
  }
  // A prior sweep may have stopped after unlinking the index entry.
  for (const name of receipts) {
    const path = join(root, name);
    const receipt = await readPin(path);
    if (receipt?.id !== name.slice(7, -5)) throw new Error("Invalid closed delivery identity");
    try {
      await unlink(path);
    } catch (error) {
      if (error.code !== "ENOENT") deferred++;
    }
  }
  return { deferred, inaccessible, rootsForGeneration };

  function rootsForGeneration(key) {
    if (!pins.size) return [];
    // Without generation metadata, a matching checkout cannot be ruled out.
    if (!key) return [...pins.values()].flatMap((roots) => [...roots]);
    return pins.get(key) ?? [];
  }
}
