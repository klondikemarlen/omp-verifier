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

// Prettier's search order. Recognize unsupported formats rather than silently applying defaults.
const CONFIG_NAMES = [
  "package.json",
  "package.yaml",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.yml",
  ".prettierrc.yaml",
  ".prettierrc.json5",
  ...["js", "ts", "mjs", "mts", "cjs", "cts"].flatMap((extension) => [
    `.prettierrc.${extension}`,
    `prettier.config.${extension}`,
  ]),
  ".prettierrc.toml",
];

export async function checkProjectFormat(root, paths) {
  let source;
  try {
    const sources = await selectedSources(root, paths);
    if (sources.length === 0) return notApplicable("No selected regular files to format check");

    const manifestPath = join(root, "package.json");
    if (!(await controlFile(manifestPath))) return notApplicable("No root package.json declares Prettier");

    const manifest = await readJson(manifestPath);
    const declaresPrettier = [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies].some(
      (dependencies) => dependencies && Object.hasOwn(dependencies, "prettier"),
    );
    if (!declaresPrettier) return notApplicable("No root package.json declares Prettier");

    const prettier = await loadProjectPrettier(root, manifestPath);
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
      const configPath = await findStaticConfig(root, directory, manifest, directoryConfigs);
      const editorconfig = await findEditorConfig(root, directory, directoryEditorConfigs);
      const config = await prettier.resolveConfig(source, {
        config: configPath ?? manifestPath,
        editorconfig,
        useCache: false,
      });
      if (config?.plugins !== undefined && (!Array.isArray(config.plugins) || config.plugins.length > 0)) {
        throw new Error("Configured Prettier plugins cannot run in the read-only format check");
      }
      const parser = config?.parser ?? inferredParser;
      if (!parser) continue;

      const contents = await readBoundedFile(source, Math.min(MAX_FILE_BYTES, remainingBytes));
      remainingBytes -= contents.length;
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contents);
      if (!(await prettier.check(text, { ...config, filepath: source, parser }))) {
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
    const path = source === undefined ? "" : `${JSON.stringify(relative(root, source))}: `;
    return {
      status: "BLOCKED",
      summary: "Project format check could not complete",
      evidence: boundedEvidence(path + String(error?.message ?? error).split("\n", 1)[0]),
    };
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
  if (paths.length > MAX_PATHS) throw new Error(`Format check is limited to ${MAX_PATHS} selected paths`);

  const sources = new Set();
  const directories = new Map([[root, true]]);
  for (const path of paths) {
    const absolute = resolve(root, path);
    if (isAbsolute(path) || absolute === root || !inside(root, absolute)) {
      throw new Error(`Selected path is not a checkout-relative file: ${JSON.stringify(path)}`);
    }
    const parts = relative(root, absolute).split(sep);
    if (parts.length > MAX_PATH_DEPTH) {
      throw new Error(`Selected path exceeds the ${MAX_PATH_DEPTH}-component limit: ${JSON.stringify(path)}`);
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
  if (!status.isFile()) throw new Error(`Expected a regular configuration file: ${path}`);
  if (status.size > MAX_CONTROL_BYTES) throw new Error(`Configuration exceeds ${MAX_CONTROL_BYTES} bytes: ${path}`);
  return true;
}

async function readBoundedFile(path, limit) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const status = await file.stat();
    if (!status.isFile()) throw new Error(`Expected a regular file: ${path}`);
    if (status.size > limit) throw new Error(`File exceeds the remaining ${limit}-byte format check limit: ${path}`);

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
    throw new Error(`Expected valid JSON configuration in ${path}`);
  }
}

async function loadProjectPrettier(root, manifestPath) {
  const installation = join(root, "node_modules", "prettier");
  let packageDirectory;
  try {
    packageDirectory = await realpath(installation);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    throw new Error("The declared Prettier dependency is not installed at node_modules/prettier", { cause: error });
  }
  if (packageDirectory === root || !inside(root, packageDirectory)) {
    throw new Error("The declared Prettier dependency resolves outside the checkout");
  }

  const packageManifest = join(packageDirectory, "package.json");
  if (!(await controlFile(packageManifest))) throw new Error("The installed Prettier package has no package.json");

  const installed = await readJson(packageManifest);
  if (installed.name !== "prettier" || typeof installed.version !== "string" || !installed.version.startsWith("3.")) {
    throw new Error("The checkout installation is not the supported Prettier 3 package");
  }

  const entry = await realpath(createRequire(manifestPath).resolve("prettier"));
  if (!inside(packageDirectory, entry) || !(await fileStatus(entry))?.isFile()) {
    throw new Error("The Prettier API entry must be a regular file in the checkout installation");
  }
  const prettier = (await import(pathToFileURL(entry).href)).default;
  if (
    !prettier?.version?.startsWith("3.") ||
    typeof prettier.check !== "function" ||
    typeof prettier.getFileInfo !== "function" ||
    typeof prettier.resolveConfig !== "function"
  ) {
    throw new Error("The checkout installation does not expose the Prettier 3 API");
  }
  return prettier;
}

async function findStaticConfig(root, directory, manifest, directoryConfigs) {
  if (directoryConfigs.has(directory)) return directoryConfigs.get(directory);

  let configPath;
  for (const name of CONFIG_NAMES) {
    const path = join(directory, name);
    if (!(await controlFile(path))) continue;

    let config;
    if (name === "package.json") {
      config = (directory === root ? manifest : await readJson(path)).prettier;
      if (!config) continue;
    } else if (name === ".prettierrc" || name === ".prettierrc.json") {
      config = await readJson(path);
    }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error(`Prettier configuration must be a local JSON object: ${path}`);
    }
    configPath = path;
    break;
  }
  if (!configPath && directory !== root) {
    configPath = await findStaticConfig(root, dirname(directory), manifest, directoryConfigs);
  }
  directoryConfigs.set(directory, configPath);
  return configPath;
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
      throw new Error("A checkout-local Git root is required to resolve .editorconfig");
    }
  }
  directoryEditorConfigs.set(directory, hasConfig);
  return hasConfig;
}
