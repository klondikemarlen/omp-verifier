import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { legacyGenerationDirectory } from "./generation-store.mjs";
import { atomicJson, readJson } from "./json-file.mjs";

const execute = promisify(execFile);
const PIN_PREFIX = "refs/omp-verifier/deliveries/";

export function pinRef(id) {
  return PIN_PREFIX + id;
}

// Before the profile index, the only durable link across temporary directories
// was the Git pin. A failed lookup cannot establish that a delivery was released.
function repositoryPath(directory, checkout) {
  const key = createHash("sha256").update(checkout).digest("hex");
  return join(directory, `repository-${key}.json`);
}

export async function rememberLegacyRepository(root, record) {
  if (record.runtimeOwner || record.verification?.checkout.path !== record.originalRoot) return;
  const directory = await legacyGenerationDirectory(root, record.verification.generation);
  if (!directory) return;
  await atomicJson(repositoryPath(directory, record.originalRoot), {
    path: record.commonDirectory,
    device: record.commonDevice,
    inode: record.commonInode,
  });
}

async function repositoryDirectory(directory, checkout) {
  const path = repositoryPath(directory, checkout);
  let file;
  try {
    file = await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (!file.isFile() || file.uid !== process.getuid() || file.mode & 0o077)
    throw new Error("Invalid delivery repository record");
  const repository = await readJson(path);
  const info = await lstat(repository.path, { bigint: true });
  if (!info.isDirectory() || String(info.dev) !== repository.device || String(info.ino) !== repository.inode) {
    throw new Error("Delivery repository location changed");
  }
  return repository.path;
}

export async function legacyGitRetention(checkout, directory) {
  // Cancellation may outlive the original Git worktree. Another delivery
  // in the same repository can still own a live ref.
  const repository = await repositoryDirectory(directory, checkout);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const { stdout } = await execute("git", ["for-each-ref", "--count=1", "--format=%(refname)", PIN_PREFIX], {
    cwd: repository ?? checkout,
    env,
    timeout: 5000,
  });
  if (stdout) return "handoff";
  // A replacement worktree can have the same path and even the same HEAD.
  // Only a recorded repository identity makes an empty ref list authoritative.
  return repository ? null : "uncertain";
}
