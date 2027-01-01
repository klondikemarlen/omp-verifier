import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";

import { validRelativePath } from "#root/omp-plugin/checkout-path.js";
import { changedEntries, deliveryGit } from "#root/omp-plugin/delivery-git.js";
import { capturedDeliverySource } from "#root/omp-plugin/delivery-scope.js";
import { goLintInputs } from "#root/omp-plugin/go-lint-inputs.js";

const VERSION = 1;
const MAX_PATHS = 2_000;
const MAX_PATH_BYTES = 96_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DIGEST = /^[a-f0-9]{64}$/;
// Cache only content digests for the lifetime of the descriptor, not source bytes.
const observedSources = new WeakMap();

export class ObsoleteVerificationSource extends Error {}
export class VerificationFreshnessPrerequisite extends Error {}

export async function captureVerificationFreshness(scope, { delivery, renames, collection = false, goModules } = {}) {
  const source = delivery && capturedDeliverySource(delivery);
  if (delivery && !source) throw new Error("The delivery scope has no captured source identity");

  const paths = new Set(scope.changedPaths);
  const selected = new Set(paths);
  for (const { from, to } of delivery?.renames ?? renames ?? []) {
    if (!selected.has(from) && !selected.has(to)) continue;

    paths.add(from);
    paths.add(to);
  }

  const baseRef = source?.baseRef;
  const sortedPaths = [...paths].sort();
  let moduleRoots;
  if (goModules?.length) {
    moduleRoots = [...goModules].sort();
  }
  const inputs = {
    version: VERSION,
    paths: sortedPaths,
    ...(moduleRoots && { goModules: moduleRoots }),
    ...(collection && { collection: true }),
    ...(baseRef === undefined ? {} : { baseRef }),
  };
  const { digest, sources } = await snapshotSources(scope, inputs, { baseline: source?.workspace });
  const freshness = { ...inputs, digest };
  observedSources.set(freshness, sources);
  return freshness;
}

export function obsoleteVerificationResult(id) {
  return {
    id,
    status: "SUPERSEDED",
    stale: true,
    summary: "Selected verification inputs changed; this result is not current advice or approval",
  };
}

export async function revalidateVerificationResult(result) {
  if (!result.freshness) return result;

  try {
    if (DIGEST.test(result.freshness.digest)) {
      const { digest, sources } = await snapshotSources(result.scope, result.freshness, {
        previous: observedSources.get(result.freshness),
      });
      if (digest === result.freshness.digest) {
        observedSources.set(result.freshness, sources);
        return result;
      }
    }
  } catch {
    // A checkout or source that cannot be observed no longer proves freshness.
  }
  return obsoleteVerificationResult(result.id);
}

export async function revalidateVerificationResults(results) {
  if (!results.some((result) => result.freshness)) return results;

  const current = [];
  for (const result of results) {
    current.push(await revalidateVerificationResult(result));
  }
  return current;
}

function validateInputs(
  { repositoryRoot, headCommit, baseCommit },
  { version, paths, baseRef, collection, goModules },
) {
  // Collection paths already fit the tracked inventory and never become Git arguments.
  const inventory =
    collection === true && headCommit === undefined && baseCommit === undefined && baseRef === undefined;
  if (
    version !== VERSION ||
    !isAbsolute(repositoryRoot) ||
    !Array.isArray(paths) ||
    paths.length === 0 ||
    (!inventory && paths.length > MAX_PATHS)
  ) {
    throw new Error("Invalid selected verification inputs");
  }
  validatePaths(paths, inventory);
  if (
    goModules !== undefined &&
    (collection ||
      headCommit !== undefined ||
      baseCommit !== undefined ||
      baseRef !== undefined ||
      !Array.isArray(goModules) ||
      goModules.length === 0 ||
      goModules.length > MAX_PATHS ||
      !goModules.every((path) => path === "." || validRelativePath(path)))
  ) {
    throw new Error("Invalid selected Go modules");
  }
  if (headCommit !== undefined || baseCommit !== undefined || baseRef !== undefined) {
    if (
      typeof baseRef !== "string" ||
      !baseRef.trim() ||
      baseRef.length > 4_096 ||
      !COMMIT.test(headCommit) ||
      !COMMIT.test(baseCommit)
    ) {
      throw new Error("Invalid selected delivery revisions");
    }
  }
}

function validatePaths(paths, inventory = false) {
  let argumentBytes = 0;
  for (const path of paths) {
    if (!validRelativePath(path)) {
      throw new Error("Verification freshness requires exact checkout-relative source paths");
    }
    if (inventory) continue;

    argumentBytes += Buffer.byteLength(path) + 1;
    if (argumentBytes > MAX_PATH_BYTES)
      throw new VerificationFreshnessPrerequisite("Verification freshness exceeds its selected-path limit");
  }
}

async function moduleSources(repositoryRoot, selectedPaths, modules, digest) {
  const paths = new Set(selectedPaths);
  const auxiliaryPaths = await goLintInputs(repositoryRoot, modules, (path) => {
    paths.add(path);
    if (paths.size > MAX_PATHS) throw new Error("Go module lint freshness exceeds its source-path limit");
  });
  if (!auxiliaryPaths) throw new ObsoleteVerificationSource("Go module lint binding changed");

  validatePaths(paths);
  for (const path of auxiliaryPaths) {
    if (paths.has(path)) continue;
    const stat = await lstat(join(repositoryRoot, path), { bigint: true });
    const generation = fileGeneration(stat);
    digest.update(JSON.stringify([path, generation]));
  }
  return [...paths].sort();
}

async function snapshotSources(scope, inputs, { baseline, previous } = {}) {
  validateInputs(scope, inputs);
  const { repositoryRoot, headCommit } = scope;
  if ((await realpath(repositoryRoot)) !== repositoryRoot) throw new Error("Not the original verification checkout");

  const checkout = await lstat(repositoryRoot, { bigint: true });
  const algorithm = headCommit?.length === 40 ? "sha1" : "sha256";
  const digest = createHash("sha256");
  digest.update(JSON.stringify([repositoryRoot, String(checkout.dev), String(checkout.ino), inputs.baseRef ?? null]));
  let remainingBytes = MAX_SOURCE_BYTES;
  const reserveBytes = (bytes) => {
    remainingBytes -= bytes;
    if (remainingBytes < 0)
      throw new VerificationFreshnessPrerequisite("Verification freshness exceeds its selected-source byte limit");
  };
  const sources = previous ?? new Map();

  let paths = inputs.paths;
  if (inputs.goModules) {
    paths = await moduleSources(repositoryRoot, paths, inputs.goModules, digest);
    digest.update(JSON.stringify(inputs.goModules));
  }

  for (const path of paths) {
    const expected = baseline?.get(path);
    const observed = await sourceFile(repositoryRoot, path, { algorithm, baseline: expected, reserveBytes, previous });
    if (
      baseline &&
      (!baseline.has(path) || expected?.object !== observed?.object || expected?.mode !== observed?.mode)
    ) {
      throw new ObsoleteVerificationSource(`Selected source changed after delivery scope capture: ${path}`);
    }
    if (!previous) sources.set(path, observed);

    digest.update(JSON.stringify([path, observed?.generation ?? null, observed?.object ?? null]));
  }

  if (inputs.baseRef !== undefined) {
    await requireDeliveryRevisions(scope, inputs);
    digest.update(
      JSON.stringify([scope.headCommit, scope.baseCommit, scope.reviewScope ?? null, scope.comparisonCommit ?? null]),
    );
  }
  return { digest: digest.digest("hex"), sources };
}

function fileGeneration(stat) {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function sourceFile(repositoryRoot, path, { algorithm, baseline, reserveBytes, previous }) {
  const target = join(repositoryRoot, path);
  const parent = dirname(target);
  let stat;
  try {
    if ((await realpath(parent)) !== parent)
      throw new VerificationFreshnessPrerequisite(`Verification freshness cannot follow a symbolic parent: ${path}`);

    stat = await lstat(target, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      if (previous?.get(path)) throw new ObsoleteVerificationSource(`Selected source disappeared: ${path}`);
      return undefined;
    }

    throw error;
  }
  if (!stat.isFile() || stat.size > BigInt(MAX_FILE_BYTES)) {
    throw new VerificationFreshnessPrerequisite(
      `Verification freshness requires a bounded regular source file: ${path}`,
    );
  }

  const size = Number(stat.size);
  reserveBytes(size);
  const generation = fileGeneration(stat);
  if (previous) {
    const observed = previous.get(path);
    if (generation !== observed?.generation) throw new ObsoleteVerificationSource(`Selected source changed: ${path}`);
    return observed;
  }
  const mode = stat.mode & 0o100n ? "100755" : "100644";
  if (baseline?.stats && generation === fileGeneration(baseline.stats)) {
    return { generation, mode, object: baseline.object };
  }

  const file = await open(target, READ_FLAGS);
  try {
    const opened = await file.stat({ bigint: true });
    if (fileGeneration(opened) !== generation || (await realpath(parent)) !== parent) {
      throw new ObsoleteVerificationSource(`Selected source changed while opening it: ${path}`);
    }

    const hash = createHash(algorithm).update(`blob ${size}\0`);
    let bytes = 0;
    if (size > 0) {
      for await (const chunk of file.createReadStream({ end: size - 1, autoClose: false })) {
        hash.update(chunk);
        bytes += chunk.length;
      }
    }
    const current = await lstat(target, { bigint: true });
    if (bytes !== size || fileGeneration(current) !== generation) {
      throw new ObsoleteVerificationSource(`Selected source changed while reading it: ${path}`);
    }
    return { generation, mode, object: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

async function requireDeliveryRevisions(scope, { paths, baseRef }) {
  const { repositoryRoot, headCommit, baseCommit, reviewScope } = scope;
  const [head, base] = await Promise.all([
    deliveryGit(repositoryRoot, ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"]),
    deliveryGit(repositoryRoot, ["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`]),
  ]);
  if (head !== `${headCommit}\n` || base !== `${baseCommit}\n`) {
    throw new ObsoleteVerificationSource("The checkout HEAD or delivery base changed");
  }
  if (reviewScope !== undefined && (await changedEntries(repositoryRoot, ["--cached", headCommit], paths)).length) {
    throw new ObsoleteVerificationSource("Staged source differs from the committed verification scope");
  }
}
