import { opendir, realpath } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";

import { validRelativePath } from "#root/omp-plugin/checkout-path.js";
import { goModuleBinding } from "#root/omp-plugin/project-lint-discovery.js";

const MAX_ENTRIES = 20_000;
const CONFIGURATION = new Set([
  ".omp-verifier.json",
  ".golangci.yml",
  ".golangci.yaml",
  ".golangci.toml",
  ".golangci.json",
  "go.mod",
  "go.sum",
  "go.work",
  "go.work.sum",
]);
const SOURCE_EXTENSIONS = new Set([
  ".go",
  ".s",
  ".S",
  ".sx",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".m",
  ".h",
  ".hh",
  ".hpp",
  ".hxx",
  ".f",
  ".F",
  ".for",
  ".f90",
  ".swig",
  ".swigcxx",
  ".syso",
]);

export async function goLintInputs(repositoryRoot, modules, addSource) {
  for (const moduleRoot of modules) {
    const command = await goModuleBinding(repositoryRoot, moduleRoot);
    if (!command) return undefined;

    if (command[0].includes("/")) {
      const executable = relative(repositoryRoot, resolve(repositoryRoot, moduleRoot, command[0]));
      if (validRelativePath(executable)) {
        addSource(executable);
      }
    }
    for (let directory = moduleRoot; ; directory = dirname(directory)) {
      for (const name of CONFIGURATION) {
        addSource(join(directory, name));
      }
      if (directory === ".") break;
    }
  }

  // Wrappers and go:embed can read arbitrary module files, including ignored ones.
  // Observe their generations, not their contents. Never follow symbolic links.
  const auxiliaryPaths = [];
  const pending = [...modules];
  const visited = new Set();
  let remaining = MAX_ENTRIES;
  while (pending.length) {
    const directory = pending.pop();
    if (visited.has(directory)) continue;
    visited.add(directory);

    const absolute = join(repositoryRoot, directory);
    if ((await realpath(absolute)) !== absolute) {
      throw new Error(`Go module lint freshness cannot follow a symbolic directory: ${directory}`);
    }

    for await (const entry of await opendir(absolute)) {
      remaining -= 1;
      if (remaining < 0) {
        throw new Error("Go module lint freshness exceeds its directory-entry limit");
      }
      if (entry.name.toLowerCase() === ".git") continue;

      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (CONFIGURATION.has(entry.name) || SOURCE_EXTENSIONS.has(extname(entry.name))) {
        addSource(path);
      } else {
        auxiliaryPaths.push(path);
      }
    }
  }
  return auxiliaryPaths.sort();
}
