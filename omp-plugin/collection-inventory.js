import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

import { deliveryGit, gitOptions } from "#root/omp-plugin/delivery-git.js";
import { isDirectoryTarget } from "#root/omp-plugin/run-target.js";
import { projectPath } from "#root/omp-plugin/verification-catalog.js";

export async function collectionInventory({ cwd, target, repo }) {
  if (repo && target !== undefined) throw new Error("Use either --repo or a run target, not both");
  if (!repo && !(await isDirectoryTarget(cwd, target))) return undefined;
  const directory = repo ? undefined : resolve(cwd, target);

  const repositoryRoot = await realpath((await deliveryGit(cwd, ["rev-parse", "--show-toplevel"])).replace(/\n$/, ""));
  let directoryPath;
  let label = "Repository";
  if (directory) {
    directoryPath = relative(repositoryRoot, directory).split(sep).join("/");
    if (
      (directoryPath && projectPath(directoryPath, "Directory target") !== directoryPath) ||
      directoryPath.split("/").includes(".git") ||
      (await realpath(directory)) !== directory
    ) {
      throw new Error("Choose a directory inside this checkout, without symbolic links");
    }

    label = directoryPath || ".";
  }

  let inventory;
  try {
    inventory = await trackedInventory(repositoryRoot, directoryPath);
  } catch (error) {
    const blocker = {
      id: "verifier:target",
      status: "BLOCKED",
      summary: "Could not read the tracked inventory",
      evidence: error.message,
      nextCheck: "Restore access to the Git index and rerun the same command.",
    };
    return { repositoryRoot, target: label, tracked: 0, paths: [], results: [blocker], unavailable: true };
  }
  return { repositoryRoot, target: label, ...inventory };
}

async function readIndexEntries(stream) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries = new Map();
  let remainder = "";
  for await (const chunk of stream) {
    const records = (remainder + decoder.decode(chunk, { stream: true })).split("\0");
    remainder = records.pop();
    for (const record of records) {
      const tab = record.indexOf("\t");
      const [mode, , stage] = record.slice(0, tab).split(" ");
      const path = record.slice(tab + 1);
      entries.set(path, stage === "0" ? mode : "unmerged");
    }
  }
  if (remainder + decoder.decode()) throw new Error("Incomplete Git index listing");
  return entries;
}

async function trackedInventory(root, directoryPath) {
  const args = ["--literal-pathspecs", "ls-files", "--cached", "--stage", "-z", "--"];
  if (directoryPath) args.push(directoryPath);

  const git = spawn("git", args, { ...gitOptions(root), stdio: ["ignore", "pipe", "pipe"] });
  let diagnostic = "";
  git.stderr.setEncoding("utf8").on("data", (chunk) => {
    if (diagnostic.length < 4000) diagnostic += chunk.slice(0, 4000 - diagnostic.length);
  });
  const closed = once(git, "close");
  const entries = readIndexEntries(git.stdout).catch(async (error) => {
    git.kill();
    await closed;
    throw error;
  });
  const [[code, signal], indexByPath] = await Promise.all([closed, entries]);
  if (code !== 0 || diagnostic) throw new Error(diagnostic.trim() || `git ls-files stopped: ${signal ?? code}`);

  const paths = [];
  const results = [];
  for (const path of Array.from(indexByPath.keys()).sort()) {
    const mode = indexByPath.get(path);
    const issue = await trackedPathIssue(root, path, mode);
    if (issue) {
      results.push({
        id: "verifier:target",
        ...issue,
        evidence: JSON.stringify(path),
      });
    } else {
      paths.push(path);
    }
  }

  return { tracked: indexByPath.size, paths, results };
}

async function trackedPathIssue(root, path, mode) {
  if (mode === "120000") return { status: "N/A", summary: "Skipped tracked symbolic link" };
  if (mode === "160000") return { status: "N/A", summary: "Skipped tracked submodule" };
  if (mode === "unmerged") return { status: "BLOCKED", summary: "Tracked path has unresolved index entries" };

  const file = resolve(root, path);
  try {
    if (
      projectPath(path, "Tracked path") !== path ||
      path.split("/").includes(".git") ||
      !(await lstat(file)).isFile() ||
      (await realpath(file)) !== file
    ) {
      return { status: "BLOCKED", summary: "Tracked path is not a regular working file without symbolic links" };
    }
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return { status: "BLOCKED", summary: "Tracked file is missing from the working tree" };
    }
    return { status: "BLOCKED", summary: `Could not inventory tracked file: ${error.message}` };
  }
}
