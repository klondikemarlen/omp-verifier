import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_PATHS = 256;
const MAX_PATH_DEPTH = 32;
const MAX_FILE_BYTES = 1_048_576;
const MAX_SOURCE_BYTES = 8 * MAX_FILE_BYTES;
const MAX_CONTROL_BYTES = 262_144;
const MAX_EVIDENCE = 3_900;

class FormatInputPrerequisite extends Error {}

// Only used when we cannot ask an installed, declared Prettier to resolve config.
const PRETTIER_CONFIG_NAMES = [
  ".prettierrc",
  ...["json", "yaml", "yml", "json5", "toml"].map((extension) => `.prettierrc.${extension}`),
  ...["js", "cjs", "mjs", "ts", "cts", "mts"].flatMap((extension) => [
    `.prettierrc.${extension}`,
    `prettier.config.${extension}`,
  ]),
];

export async function checkProjectFormat(root, paths) {
  let source;
  try {
    if (paths.length > MAX_PATHS) {
      return {
        status: "BLOCKED",
        summary: `Format check is limited to ${MAX_PATHS} selected paths`,
        nextCheck: "Check smaller groups of files within the format path limit.",
      };
    }
    const sources = await selectedSources(root, paths);
    if (sources.length === 0) return notApplicable("No selected regular files to format check");

    const manifestPath = join(root, "package.json");
    const manifest = (await controlFile(manifestPath)) ? await readJson(manifestPath) : undefined;
    const declaresPrettier = [manifest?.dependencies, manifest?.devDependencies, manifest?.optionalDependencies].some(
      (dependencies) => dependencies && Object.hasOwn(dependencies, "prettier"),
    );
    if (!declaresPrettier) {
      const config = manifest?.prettier ? manifestPath : await findPrettierSetupSignal(root, sources);
      if (!config) return notApplicable("No checkout configuration or root dependency indicates Prettier");

      return {
        status: "BLOCKED",
        summary: "Prettier is configured but not declared as a root dependency",
        evidence: relative(root, config),
        nextCheck: "Declare Prettier 3 in the root package.json and install it with the project's package manager.",
      };
    }

    const installation = join(root, "node_modules", "prettier");
    const packageDirectory = await realpath(installation).catch((error) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
      return undefined;
    });
    if (!packageDirectory) {
      return {
        status: "BLOCKED",
        summary: "Prettier is declared but not installed",
        evidence: "Expected a project-local installation at node_modules/prettier.",
        nextCheck: "Install the checkout's declared dependencies with its package manager, then rerun the check.",
      };
    }
    const prettier = await loadProjectPrettier(root, manifestPath, packageDirectory);
    const ignorePath = [];
    for (const name of [".gitignore", ".prettierignore"]) {
      const path = join(root, name);
      if (await controlFile(path)) ignorePath.push(path);
    }

    const directoryConfigs = new Map();
    const directoryEditorConfigs = new Map();
    const mismatches = [];
    let checked = 0;
    let remainingBytes = MAX_SOURCE_BYTES;
    for (source of sources) {
      const { ignored, inferredParser } = await prettier.getFileInfo(source, { ignorePath, resolveConfig: false });
      if (ignored) continue;

      const directory = dirname(source);
      if (!directoryConfigs.has(directory)) {
        directoryConfigs.set(directory, await findProjectConfig(prettier, root, source));
      }
      const editorconfig = await findEditorConfig(root, directory, directoryEditorConfigs);
      const config = await prettier.resolveConfig(source, {
        config: directoryConfigs.get(directory) ?? manifestPath,
        editorconfig,
        useCache: false,
      });
      let parser = config?.parser ?? inferredParser;
      if (!config?.parser && config?.plugins?.length) {
        ({ inferredParser: parser } = await prettier.getFileInfo(source, {
          ignorePath,
          resolveConfig: false,
          plugins: config.plugins,
        }));
      }
      if (!parser) continue;

      let text;
      try {
        const contents = await readBoundedFile(source, Math.min(MAX_FILE_BYTES, remainingBytes));
        remainingBytes -= contents.length;
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contents);
      } catch (error) {
        const path = JSON.stringify(relative(root, source));
        if (error instanceof FormatInputPrerequisite || ["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) {
          return {
            status: "BLOCKED",
            summary: "The selected formatter input is unavailable or outside the check limits",
            evidence: path,
            nextCheck: "Select a regular file within the format check limits and retry.",
          };
        }
        return {
          status: "ERROR",
          summary: "Could not read the selected formatter input as UTF-8",
          evidence: path,
          nextCheck: "Check file access and encoding, then rerun the formatter on the same source.",
        };
      }
      let formatted;
      try {
        formatted = await prettier.check(text, { ...config, filepath: source, parser });
      } catch (error) {
        if (error?.code === "ERR_MODULE_NOT_FOUND" || error?.code === "MODULE_NOT_FOUND") {
          const evidence = boundedEvidence(JSON.stringify(relative(root, source)));
          return {
            status: "BLOCKED",
            summary: "A required Prettier dependency is unavailable",
            evidence,
            nextCheck: "Restore the checkout's declared Prettier plugins and dependencies, then retry.",
          };
        }
        const evidence = boundedEvidence(JSON.stringify(relative(root, source)));
        return {
          status: "ERROR",
          summary: "Prettier could not check the selected source",
          evidence,
          nextCheck: "Run the project formatter in check mode on this file and retry after resolving the error.",
        };
      }
      if (!formatted) {
        mismatches.push(JSON.stringify(relative(root, source)));
      }
      checked++;
    }

    if (mismatches.length > 0) {
      return {
        status: "FAIL",
        summary: `Prettier formatting differs for ${mismatches.length} of ${checked} checked files`,
        evidence: boundedEvidence(mismatches.join("\n")),
      };
    }
    if (checked === 0) return notApplicable("No selected files are supported and unignored by Prettier");
    return { status: "PASS", summary: `Prettier checked ${checked} selected files without formatting differences` };
  } catch (error) {
    const unavailable =
      error instanceof FormatInputPrerequisite ||
      ["ENOENT", "ENOTDIR", "ELOOP", "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"].includes(error?.code);
    const failure = {
      status: unavailable ? "BLOCKED" : "ERROR",
      summary: "Project format check could not load its inputs or configuration",
      nextCheck: "Check the selected paths, local Prettier configuration and installed plugins, then retry.",
    };
    if (error instanceof FormatInputPrerequisite) {
      failure.evidence = boundedEvidence(error.message.replace(`${root}/`, ""));
    } else if (source) {
      failure.evidence = boundedEvidence(JSON.stringify(relative(root, source)));
    }
    return failure;
  }
}

function notApplicable(summary) {
  return { status: "N/A", summary };
}

function boundedEvidence(evidence) {
  if (evidence.length <= MAX_EVIDENCE) return evidence;
  return `${evidence.slice(0, MAX_EVIDENCE - 1)}…`;
}

function inside(root, absolute) {
  const path = relative(root, absolute);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function selectedSources(root, paths) {
  const sources = new Set();
  const directories = new Map([[root, true]]);
  for (const path of paths) {
    const absolute = resolve(root, path);
    if (isAbsolute(path) || absolute === root || !inside(root, absolute)) {
      throw new FormatInputPrerequisite(`Selected path is not a checkout-relative file: ${JSON.stringify(path)}`);
    }
    const parts = relative(root, absolute).split(sep);
    if (parts.length > MAX_PATH_DEPTH) {
      throw new FormatInputPrerequisite(
        `Selected path exceeds the ${MAX_PATH_DEPTH}-component limit: ${JSON.stringify(path)}`,
      );
    }

    let directory = root;
    for (const part of parts.slice(0, -1)) {
      directory = join(directory, part);
      if (!directories.has(directory)) directories.set(directory, (await fileStatus(directory))?.isDirectory());
      if (!directories.get(directory)) break;
    }
    if (directories.get(directory) && (await fileStatus(absolute))?.isFile()) sources.add(absolute);
  }
  return [...sources];
}

async function fileStatus(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  }
}

async function controlFile(path) {
  const status = await fileStatus(path);
  if (!status) return false;
  if (!status.isFile()) throw new FormatInputPrerequisite(`Expected a regular configuration file: ${path}`);
  if (status.size > MAX_CONTROL_BYTES)
    throw new FormatInputPrerequisite(`Configuration exceeds ${MAX_CONTROL_BYTES} bytes: ${path}`);
  return true;
}

async function readBoundedFile(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const status = await file.stat();
    if (!status.isFile()) throw new FormatInputPrerequisite(`Expected a regular file: ${path}`);
    if (status.size > limit)
      throw new FormatInputPrerequisite(`File exceeds the remaining ${limit}-byte format check limit: ${path}`);

    const buffer = Buffer.allocUnsafe(status.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== status.size) throw new Error(`File changed size during format check: ${path}`);
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

async function readJson(path) {
  const contents = await readBoundedFile(path, MAX_CONTROL_BYTES);
  try {
    return JSON.parse(contents.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new FormatInputPrerequisite(`Expected valid JSON configuration in ${path}`);
  }
}

async function findPrettierSetupSignal(root, sources) {
  const checked = new Set();
  for (const source of sources) {
    let directory = dirname(source);
    while (!checked.has(directory)) {
      checked.add(directory);
      for (const name of PRETTIER_CONFIG_NAMES) {
        const path = join(directory, name);
        if (await fileStatus(path)) return path;
      }
      if (directory === root) break;
      directory = dirname(directory);
    }
  }
}

async function loadProjectPrettier(root, manifestPath, packageDirectory) {
  if (packageDirectory === root || !inside(root, packageDirectory)) {
    throw new FormatInputPrerequisite("The declared Prettier dependency resolves outside the checkout");
  }

  const packageManifest = join(packageDirectory, "package.json");
  if (!(await controlFile(packageManifest)))
    throw new FormatInputPrerequisite("The installed Prettier package has no package.json");

  const installed = await readJson(packageManifest);
  if (installed.name !== "prettier" || typeof installed.version !== "string" || !installed.version.startsWith("3.")) {
    throw new FormatInputPrerequisite("The checkout installation is not the supported Prettier 3 package");
  }

  const entry = await realpath(createRequire(manifestPath).resolve("prettier"));
  if (!inside(packageDirectory, entry) || !(await fileStatus(entry))?.isFile()) {
    throw new FormatInputPrerequisite("The Prettier API entry must be a regular file in the checkout installation");
  }
  const prettier = (await import(pathToFileURL(entry).href)).default;
  if (
    !prettier?.version?.startsWith("3.") ||
    typeof prettier.check !== "function" ||
    typeof prettier.getFileInfo !== "function" ||
    typeof prettier.resolveConfig !== "function" ||
    typeof prettier.resolveConfigFile !== "function"
  ) {
    throw new FormatInputPrerequisite("The checkout installation does not expose the Prettier 3 API");
  }
  return prettier;
}

async function findProjectConfig(prettier, root, source) {
  const path = await prettier.resolveConfigFile(source);
  if (!path || !inside(root, path)) return undefined;
  if (!(await controlFile(path))) throw new FormatInputPrerequisite(`Prettier configuration disappeared: ${path}`);
  return path;
}

async function findEditorConfig(root, directory, directoryEditorConfigs) {
  if (directoryEditorConfigs.has(directory)) return directoryEditorConfigs.get(directory);

  const hasLocalConfig = await controlFile(join(directory, ".editorconfig"));
  let hasParentConfig = false;
  if (directory !== root) hasParentConfig = await findEditorConfig(root, dirname(directory), directoryEditorConfigs);
  const hasConfig = hasLocalConfig || hasParentConfig;
  if (hasLocalConfig && !hasParentConfig) {
    const marker = await fileStatus(join(root, ".git"));
    if (!marker?.isFile() && !marker?.isDirectory()) {
      throw new FormatInputPrerequisite("A checkout-local Git root is required to resolve .editorconfig");
    }
  }
  directoryEditorConfigs.set(directory, hasConfig);
  return hasConfig;
}
