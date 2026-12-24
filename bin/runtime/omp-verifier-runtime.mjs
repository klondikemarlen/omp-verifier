#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { hash, REQUEST_ID, requestIdentity, reviewFolders } from "./review-storage.mjs";
import { lstatSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  activeGeneration,
  directories,
  frozenGeneration,
  generationDirectory,
  GENERATION_ID,
  isDirectory,
  readGeneration,
  withRuntimeLock,
} from "./generation-store.mjs";
import { atomicJson } from "./json-file.mjs";
import { collectGenerations } from "./generation-collection.mjs";
import { rejectExpired } from "./review-retention.mjs";

const execute = promisify(execFile);

class InvalidReviewRequestPath extends Error {
  constructor(reason = "Invalid review request path or UUID.") {
    super(
      `${reason} Retry the last page footer's exact Next command, or copy the complete request path from the coordinator's response. Do not prepare a new review for this argument error.`,
    );
  }
}

function reviewRequestArgument(args) {
  if (!["review", "evaluate", "diagnostics", "resume-checkpoint", "assess"].includes(args[0])) {
    return undefined;
  }
  for (const argument of args) {
    if (argument === "--") {
      break;
    }
    if (argument === "--help" || argument === "-h") {
      return undefined;
    }
  }
  if (!args[1]) {
    throw new InvalidReviewRequestPath();
  }
  return args[1];
}

function generationForRequestPath(root, requestPath) {
  const request = resolve(requestPath);
  const parts = relative(join(root, "reviews"), request).split("/");
  if (parts[0] === "..") {
    // A complete file from another runtime belongs to its original coordinator.
    if (!lstatSync(request, { throwIfNoEntry: false })?.isFile()) {
      throw new InvalidReviewRequestPath();
    }
    throw new Error(
      "Request predates generation isolation or belongs to another runtime; use its original coordinator or prepare a fresh complete review",
    );
  }
  // Only the generation prefix belongs to the launcher. Its coordinator owns the rest.
  if (!GENERATION_ID.test(parts[0]) || parts.length < 2) {
    throw new InvalidReviewRequestPath();
  }
  return parts[0];
}

async function checkoutNamespace() {
  // Match semantic-evaluations.js#currentRepositoryRoot and projectCacheDirectory.
  let root = await realpath(process.cwd());
  try {
    const { stdout } = await execute("git", ["-C", root, "rev-parse", "--show-toplevel"], {
      maxBuffer: 4_000_000,
    });
    root = await realpath(stdout.trim());
  } catch {
    // Non-git projects use the canonical working directory itself.
  }
  return hash(root);
}

async function findReviewRequest(root, namespace, requestId) {
  const generations = join(root, "generations");
  const reviews = join(root, "reviews");
  if (!(await isDirectory(generations)) || !(await isDirectory(reviews))) {
    throw new InvalidReviewRequestPath();
  }

  let match;
  for (const generation of await directories(generations)) {
    if (!generation.isDirectory() || !GENERATION_ID.test(generation.name)) continue;

    const generationReviews = join(reviews, generation.name);
    const checkoutReviews = join(generationReviews, namespace);
    const requests = join(checkoutReviews, reviewFolders.requests);
    if (
      !(await isDirectory(generationReviews)) ||
      !(await isDirectory(checkoutReviews)) ||
      !(await isDirectory(requests))
    ) {
      continue;
    }

    for (const entry of await directories(requests)) {
      if (!entry.isFile() || !entry.name.includes(requestId) || requestIdentity(entry.name)?.requestId !== requestId)
        continue;

      if (match) {
        throw new InvalidReviewRequestPath("Ambiguous review request UUID in this checkout.");
      }
      match = {
        id: generation.name,
        path: join(requests, entry.name),
      };
    }
  }

  if (!match) {
    for (const generation of await directories(reviews)) {
      if (generation.isDirectory() && GENERATION_ID.test(generation.name)) {
        await rejectExpired(root, generation.name, namespace, requestId);
      }
    }
    throw new InvalidReviewRequestPath("No exact review request UUID found in this checkout.");
  }
  return match;
}

export async function dispatchGeneration(root, args) {
  const boundReviewer = Boolean(process.env.OMP_VERIFIER_FRESH_REVIEWER || process.env.OMP_VERIFIER_ONE_SHOT_REQUEST);
  const request = reviewRequestArgument(args);
  let namespace;
  let requestPathGeneration;
  if (request) {
    if (!boundReviewer && request.length === 36 && REQUEST_ID.test(request)) {
      namespace = await checkoutNamespace();
    } else {
      requestPathGeneration = generationForRequestPath(root, request);
    }
  }

  let leasePath;
  let child;
  let completion;
  let cancellationSignal;

  function forwardCancellation(signal) {
    if (cancellationSignal) return;

    cancellationSignal = signal;
    child.kill(signal);
  }

  async function startCoordinator() {
    let requested = requestPathGeneration;
    let coordinatorArgs = args;
    if (namespace) {
      const match = await findReviewRequest(root, namespace, request);
      requested = match.id;
      coordinatorArgs = [args[0], match.path, ...args.slice(2)];
    }

    if (requested) {
      const [checkout, folder, file, extra] = relative(
        join(root, "reviews", requested),
        resolve(coordinatorArgs[1]),
      ).split("/");
      if (folder === reviewFolders.requests) {
        const identity = file && requestIdentity(file);
        if (!identity || extra !== undefined) throw new InvalidReviewRequestPath();
        await rejectExpired(root, requested, checkout, identity.requestId);
      }
    }
    const active = await activeGeneration(root);
    const id = requested ?? active.id;
    const directory = generationDirectory(root, id);
    const generation = requested ? await readGeneration(directory, id) : active;
    if (!generation.activated) {
      throw new Error("Unavailable verifier generation");
    }
    const { identity, packageDirectory } = frozenGeneration(directory, generation.identity);
    const coordinator = join(packageDirectory, "omp-verifier", "bin", "omp-verifier.js");
    const cache = join(root, "reviews", id);
    const launcher = join(dirname(root), "omp-verifier.mjs");
    const agentDir = dirname(dirname(root));
    const environment = {
      ...process.env,
      OMP_VERIFIER_RUNTIME_ROOT: root,
      OMP_VERIFIER_GENERATION: identity,
      OMP_VERIFIER_SEMANTIC_CACHE: cache,
      OMP_VERIFIER_COORDINATOR: launcher,
      OMP_VERIFIER_REQUEST_ID_ARGUMENT: boundReviewer ? "0" : "1",
      OMP_VERIFIER_PACKAGE_DIRECTORY: packageDirectory,
      PI_CODING_AGENT_DIR: agentDir,
    };
    leasePath = join(directory, "leases", `${randomUUID()}.json`);
    delete environment.OMP_VERIFIER_COLLECTION_LEASE;
    if (args[0] === "generation" && args[1] === "collect") environment.OMP_VERIFIER_COLLECTION_LEASE = leasePath;
    await atomicJson(leasePath, {
      pid: process.pid,
    });
    child = spawn(process.execPath, [coordinator, ...coordinatorArgs], {
      env: environment,
      stdio: "inherit",
    });
    completion = new Promise((accept) => {
      child.once("exit", (code, signal) =>
        accept({
          code,
          signal,
        }),
      );
    });
    process.on("SIGINT", forwardCancellation);
    process.on("SIGTERM", forwardCancellation);
    await new Promise((accept, reject) => {
      child.once("spawn", accept);
      child.once("error", reject);
    });
  }

  try {
    await withRuntimeLock(root, startCoordinator);
    const { code, signal } = await completion;
    if (signal === "SIGINT" || signal === "SIGTERM") {
      cancellationSignal ??= signal;
    }
    return code ?? 1;
  } finally {
    try {
      if (leasePath) {
        await withRuntimeLock(root, async () => {
          await rm(leasePath, {
            force: true,
          });
          if (["run", "automatic", "assess", "evaluate"].includes(args[0]) && !boundReviewer && !cancellationSignal) {
            await collectGenerations(root, { automatic: true }).catch((error) => {
              process.stderr.write(`Verifier storage cleanup deferred: ${error.message}\n`);
            });
          }
        });
      }
    } finally {
      process.off("SIGINT", forwardCancellation);
      process.off("SIGTERM", forwardCancellation);
      if (cancellationSignal) process.kill(process.pid, cancellationSignal);
    }
  }
}

export async function launch(launcherUrl) {
  const root = join(dirname(fileURLToPath(launcherUrl)), "runtime");
  try {
    process.exitCode = await dispatchGeneration(root, process.argv.slice(2));
  } catch (error) {
    if (error instanceof InvalidReviewRequestPath) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 2;
    } else {
      process.stderr.write(`BLOCKED verifier:generation\n${error.message}\n`);
      process.exitCode = 1;
    }
  }
}
