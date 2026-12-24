import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { privateDirectory } from "./private-directory.mjs";
import { withStorageLock } from "./storage-lock.mjs";
import { validateRecordedBlockers } from "./delivery-verification.mjs";

const execute = promisify(execFile);
const PIN_PREFIX = "refs/omp-verifier/deliveries/";

export function pinRef(id) {
  return PIN_PREFIX + id;
}

// Before the profile index, the only durable link across temporary directories
// was the Git pin. A failed lookup cannot establish that a delivery was released.
export async function legacyDeliveryPinned(checkout) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const { stdout } = await execute("git", ["for-each-ref", "--count=1", "--format=%(refname)", PIN_PREFIX], {
    cwd: checkout,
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

// A later invocation of this profile may have a different TMPDIR. Publish
// the location before committing a check, while its generation is leased.
async function rememberHandoff(root, { id, verification }) {
  const index = join(root, "handoffs");
  await privateDirectory(index);
  const temporary = join(index, `${randomUUID()}.tmp`);
  await writeRecord(temporary, {
    store: DELIVERY_DIRECTORY,
    generation: verification.generation,
    checkout: verification.checkout.path,
  });
  await rename(temporary, join(index, id));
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
    async function recordCheck(verification) {
      record.verification = verification;
      validateRecord(record, basename(directory));
      const root = process.env.OMP_VERIFIER_RUNTIME_ROOT;
      if (root) await rememberHandoff(root, record);
      await commitRecord();
    }

    async function save() {
      validateRecord(record, basename(directory));
      await commitRecord();
    }

    async function commitRecord() {
      const temporaryPath = join(directory, `${randomUUID()}.tmp`);
      await writeRecord(temporaryPath, record);
      await rename(temporaryPath, handoffPath);
    }
    return await operation({ record, save, recordCheck, checkoutPath: recoveryCheckout(record.id) });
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

export function frozenVerificationGeneration(packageDirectory, identity) {
  return createHash("sha256").update(packageDirectory).update(`\0${identity}`).digest("hex");
}

export async function protectedDeliveryCheckouts(root) {
  const pins = new Map();
  let deferred = 0;
  function pin(generation, path) {
    if (!pins.has(generation)) pins.set(generation, new Set());
    pins.get(generation).add(path);
  }
  function protect(record) {
    if (!record.verification) return;
    pin(record.verification.generation, record.verification.checkout.path);
  }

  const index = join(root, "handoffs");
  await privateDirectory(index);
  for (const id of await readdir(index)) {
    if (!ID_PATTERN.test(id)) continue;
    const location = join(index, id);
    await privateEntry(location, false);
    const { store, generation, checkout } = JSON.parse(await readFile(location, "utf8"));
    if (
      basename(store) !== basename(DELIVERY_DIRECTORY) ||
      !/^[a-f0-9]{64}$/.test(generation) ||
      !isAbsolute(checkout)
    ) {
      throw new Error("Invalid delivery pin");
    }
    const path = join(store, id, "handoff.json");
    let record;
    try {
      await validateHandoffPath(path, store);
      record = await readHandoff(path, validatePin);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      // A cleared temporary directory is not proof of release.
      pin(generation, checkout);
      continue;
    }
    if (!["RELEASED", "CANCELLED"].includes(record.status)) {
      protect(record);
      continue;
    }
    // Terminal records own no evidence. Retry housekeeping on the next sweep.
    try {
      await unlink(location);
    } catch (error) {
      if (error.code !== "ENOENT") deferred++;
    }
  }
  return { deferred, rootsForGeneration };

  function rootsForGeneration(directory, identity) {
    if (!pins.size) return [];
    // Without generation metadata, a matching checkout cannot be ruled out.
    if (!identity) return [...pins.values()].flatMap((roots) => [...roots]);
    const key = frozenVerificationGeneration(join(directory, "node_modules"), JSON.stringify(identity));
    return pins.get(key) ?? [];
  }
}
