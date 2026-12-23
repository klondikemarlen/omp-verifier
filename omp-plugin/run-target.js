import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";

import { deliveryGit } from "#root/omp-plugin/delivery-git.js";
import { projectPath } from "#root/omp-plugin/verification-catalog.js";

export async function selectedFile(repositoryRoot, cwd, target) {
  const file = resolve(cwd, target);
  const path = relative(repositoryRoot, file);
  if (
    projectPath(path, "Run target") !== path ||
    path.split("/").includes(".git") ||
    (await realpath(file)) !== file ||
    !(await lstat(file)).isFile()
  ) {
    throw new Error("Choose a regular file inside this checkout, without symbolic links");
  }
  return path;
}

async function resolveCommit(cwd, target) {
  const objects = (await deliveryGit(cwd, ["rev-parse", `--disambiguate=${target.toLowerCase()}`])).trim().split("\n");
  if (
    objects.length !== 1 ||
    !objects[0] ||
    (await deliveryGit(cwd, ["cat-file", "-t", objects[0]])).trim() !== "commit"
  ) {
    throw new Error(`Expected a unique local commit hash: ${target}. Prefix a file name with ./ to select it.`);
  }
  return objects[0];
}

export function isCommitRunTarget(target) {
  return target === "latest" || /^[a-f0-9]{4,64}$/i.test(target ?? "");
}

export async function isDirectoryTarget(cwd, target) {
  if (typeof target !== "string" || !target || isCommitRunTarget(target)) return false;
  try {
    return (await lstat(resolve(cwd, target))).isDirectory();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

// Keep the snapshot alive through assessment and the reporter's final freshness check.
export async function withRunTarget(cwd, target, run) {
  if (!isCommitRunTarget(target)) return run(cwd, target);

  const root = (await deliveryGit(cwd, ["rev-parse", "--show-toplevel"])).trimEnd();
  const head = (await deliveryGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).trim();
  const commit = target === "latest" ? head : await resolveCommit(root, target);
  if (commit === head && !(await deliveryGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]))) {
    return run(root, { commit });
  }

  // A private object-sharing clone avoids moving HEAD or registering a worktree in the user's repo.
  const checkout = await mkdtemp(resolve(tmpdir(), "verifier-commit-"));
  try {
    await deliveryGit(root, ["clone", "--quiet", "--shared", "--no-checkout", "--", root, checkout]);
    await deliveryGit(checkout, ["-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", commit]);
    return await run(checkout, { commit, isolated: true });
  } finally {
    await rm(checkout, { recursive: true, force: true });
  }
}
