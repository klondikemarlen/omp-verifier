import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { MAX_FILE_EVIDENCE_BYTES, normalizedProjectPath } from "#root/omp-plugin/semantic-project-source.js";
import { SemanticCaptureError } from "#root/omp-plugin/semantic-capture-error.js";

const execFileAsync = promisify(execFile);
const MAX_BLOB_SCAN_BYTES = 8_000_000;
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_TREE_PATH_ARGUMENT_BYTES = 96_000;
// With at most one record per exact path and less than 80 bytes of metadata
// per record, this also keeps each response well below deliveryGit's buffer.
const MAX_TREE_BATCH_PATHS = 2_000;
const SURROUNDING_RADIUS = 3;

export class InvalidSupportingRange extends Error {
  constructor(selector, reason) {
    super(`--supporting-range ${JSON.stringify(selector)} ${reason}.`);
    this.selector = selector;
  }
}

export async function fileSupportHeadCommit(root) {
  try {
    const revision = (await deliveryGit(root, ["rev-parse", "--show-toplevel", "HEAD^{commit}"])).replace(/\n$/, "");
    const separator = revision.lastIndexOf("\n");
    if (separator < 0 || (await realpath(revision.slice(0, separator))) !== (await realpath(root))) return undefined;

    const headCommit = revision.slice(separator + 1);
    if (GIT_OBJECT_ID.test(headCommit)) return headCommit;
  } catch {
    // Whole-file verification also works without a Git checkout or an initial commit.
  }
}

export async function prepareFileSupportingRanges(root, selectors, headCommit) {
  const headBlobs = await readRevisionBlobs(root, headCommit, new Set(selectors.map(({ path }) => path)));
  const readSupportBlob = pinnedBlobReader(root);
  let validatedPath;

  return async (selection, maxBytes) => {
    const { path, selector } = selection;
    try {
      const object = selectedBlob(headBlobs, path);
      if (!object) throw new Error("path is not tracked at the pinned head");

      const blob = await readSupportBlob(object);
      if (validatedPath !== path) {
        if (!(await matchesWorkingFile(root, path, blob))) {
          throw new Error(
            "working file differs from the pinned head or is unavailable; restore its pinned contents or choose another support path",
          );
        }
        validatedPath = path;
      }
      return readExactSupportingRange(selection, headCommit, blob, maxBytes);
    } catch (error) {
      if (error instanceof InvalidSupportingRange || error instanceof SemanticCaptureError) throw error;
      throw new InvalidSupportingRange(selector, `is unavailable: ${error.message}`);
    }
  };
}

async function matchesWorkingFile(root, path, blob) {
  const absolutePath = resolve(root, path);
  try {
    if ((await realpath(absolutePath)) !== absolutePath) return false;

    // Do not rely on Git's index flags or stat cache to detect draft edits.
    const file = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const state = await file.stat();
      if (!state.isFile() || state.size !== blob.length) return false;

      const buffer = Buffer.allocUnsafe(Math.min(blob.length + 1, 64 * 1024));
      let position = 0;
      while (position < blob.length) {
        const length = Math.min(buffer.length, blob.length - position);
        const { bytesRead } = await file.read(buffer, 0, length, position);
        if (!bytesRead || !buffer.subarray(0, bytesRead).equals(blob.subarray(position, position + bytesRead))) {
          return false;
        }
        position += bytesRead;
      }

      const { bytesRead } = await file.read(buffer, 0, 1, position);
      return bytesRead === 0;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return false;

    throw error;
  }
}

function pinnedBlobReader(root) {
  let lastBlob;
  let lastObject;

  return async (object) => {
    if (object !== lastObject) {
      lastBlob = await textBlob(root, object);
      lastObject = object;
    }
    return lastBlob;
  };
}

function readExactSupportingRange({ path, startLine, endLine, selector }, headCommit, blob, maxBytes) {
  const records = [];
  appendExcerptRecords(
    records,
    blob,
    [[startLine, endLine]],
    {
      path,
      state: "present",
      reference: `${headCommit}:${path}`,
      source: "supporting-hunk",
      selector,
    },
    {
      remainingBytes: maxBytes,
      exceeded: `supporting range exceeds the remaining ${maxBytes}-byte pinned evidence allowance`,
      outOfBounds: (lastLine) =>
        new InvalidSupportingRange(
          selector,
          `is outside the committed source (line count at the pinned head: ${lastLine})`,
        ),
    },
  );
  return records;
}

export async function prepareDeliveryHunks(root, { changedPaths, supportingPaths, pinnedSupport, delivery }) {
  const { comparisonCommit, headCommit, deletedPaths, lineRanges, removedLineRanges } = delivery;
  const changed = new Set(changedPaths);
  const deleted = new Set(deletedPaths);
  const renameSources = new Map();
  const renameDestinations = new Map();

  for (const { from, to } of delivery.renames ?? []) {
    if (!renameSources.has(to)) {
      renameSources.set(to, from);
    }
    if (!renameDestinations.has(from)) {
      renameDestinations.set(from, to);
    }
  }

  const selections = new Map();
  const comparisonPaths = new Set();
  const headPaths = new Set();
  const hasPinnedRevisions = GIT_OBJECT_ID.test(comparisonCommit) && GIT_OBJECT_ID.test(headCommit);

  for (const path of [...changedPaths, ...supportingPaths]) {
    try {
      if (changed.has(path) && renameDestinations.has(path) && !Object.hasOwn(lineRanges, path) && !deleted.has(path)) {
        const renamedTo = renameDestinations.get(path);
        if (!changed.has(renamedTo)) {
          throw new Error(
            `rename destination ${renamedTo} is outside this check's selected paths; its hunks cannot be reviewed under the old name`,
          );
        }
        selections.set(path, { renamedTo });
        continue;
      }
      if (!hasPinnedRevisions) {
        throw new Error("changed hunks require pinned comparison and head revisions");
      }
      if (normalizedProjectPath(path, "changed hunk path") !== path || !hasExactGitPathSegments(path)) {
        throw new Error("unsupported Git changed hunk path");
      }

      const sourcePath = renameSources.get(path) ?? path;
      if (
        sourcePath !== path &&
        (normalizedProjectPath(sourcePath, "rename source") !== sourcePath || !hasExactGitPathSegments(sourcePath))
      ) {
        throw new Error("unsupported Git rename source path");
      }

      const beforeRanges = scopedRanges(removedLineRanges, path);
      const afterRanges = scopedRanges(lineRanges, path);
      selections.set(path, { sourcePath, beforeRanges, afterRanges });
      comparisonPaths.add(sourcePath);
      headPaths.add(path);
    } catch (error) {
      selections.set(path, error);
    }
  }

  for (const selection of pinnedSupport) {
    if (selection.kind === "surrounding") {
      validateSurroundingAnchor(selection, selections.get(selection.path));
    } else {
      if (!hasPinnedRevisions) {
        throw new Error("--supporting-range requires pinned comparison and head revisions");
      }
      headPaths.add(selection.path);
    }
  }

  const comparisonBlobs = await readRevisionBlobs(root, comparisonCommit, comparisonPaths);
  const headBlobs = await readRevisionBlobs(root, headCommit, headPaths);

  const readSupportBlob = pinnedBlobReader(root);

  async function readHunks(path, maxBytes) {
    const selection = selections.get(path);
    if (selection instanceof Error) {
      throw selection;
    }
    if (Object.hasOwn(selection, "renamedTo")) {
      return [{ path, state: "renamed", renamedTo: selection.renamedTo, source: "changed-code" }];
    }

    const beforeObject = selectedBlob(comparisonBlobs, selection.sourcePath);
    const afterObject = selectedBlob(headBlobs, path);
    return readDeliveryHunks(root, {
      path,
      selection,
      delivery,
      deleted: deleted.has(path),
      beforeObject,
      afterObject,
      maxBytes,
    });
  }

  async function readPinnedSupport(selection, maxBytes, admitted) {
    if (selection.kind === "surrounding") {
      return readSurrounding(selection, maxBytes, admitted);
    }

    const object = selectedBlob(headBlobs, selection.path);
    if (!object) {
      throw new Error("path is not tracked at the pinned delivery head");
    }
    return readExactSupportingRange(selection, headCommit, await readSupportBlob(object), maxBytes);
  }

  async function readSurrounding({ path, state, line, selector }, maxBytes, admitted) {
    const selection = selections.get(path);
    const { sourcePath, beforeRanges, afterRanges } = selection;
    const beforeObject = selectedBlob(comparisonBlobs, sourcePath);
    const afterObject = selectedBlob(headBlobs, path);
    validateHunkBlobs({ path, selection, delivery, deleted: deleted.has(path), beforeObject, afterObject });

    let object = afterObject;
    let changedRanges = afterRanges;
    let reference = `${headCommit}:${path}`;
    if (state === "deleted") {
      object = beforeObject;
      changedRanges = beforeRanges;
      reference = `${comparisonCommit}:${sourcePath}`;
    }
    const blob = await readSupportBlob(object);
    const alreadyCaptured = admitted.filter(
      (record) => record.selector && record.reference === reference && record.path === path && record.state === state,
    );
    const ranges = surroundingRanges(blob, line, changedRanges, alreadyCaptured);
    const records = [];
    appendExcerptRecords(
      records,
      blob,
      ranges,
      {
        path,
        state,
        reference,
        source: "supporting-hunk",
        selector,
      },
      {
        remainingBytes: maxBytes,
        exceeded: `surrounding lines exceed the remaining ${maxBytes}-byte surrounding evidence allowance`,
      },
    );
    return records.filter((record) => record.content.trim());
  }

  return { readHunks, readPinnedSupport };
}

// Callers use normalizedProjectPath to enforce the project boundary first.
export function hasExactGitPathSegments(path) {
  return path.isWellFormed() && !path.includes("\0") && !path.split("/").some((part) => !part || part === ".");
}

export async function classifyPinnedContextPaths(root, paths, { comparisonCommit, headCommit }) {
  const [comparison, head] = await Promise.all([
    readRevisionBlobs(root, comparisonCommit, paths),
    readRevisionBlobs(root, headCommit, paths),
  ]);
  const unchanged = [];
  const unavailable = [];

  for (const path of paths) {
    const headBlob = head.get(path);
    if (typeof headBlob === "string" && comparison.get(path) === headBlob) {
      unchanged.push(path);
    } else {
      unavailable.push(path);
    }
  }

  return { unchanged, unavailable };
}

function validateSurroundingAnchor({ state, line, selector }, selection) {
  if (selection instanceof Error) {
    throw new Error(`cannot select --surrounding ${selector}: ${selection.message}`, { cause: selection });
  }
  if (selection.renamedTo) {
    throw new Error(`--surrounding ${selector} must use the selected rename destination: ${selection.renamedTo}`);
  }

  const ranges = state === "deleted" ? selection.beforeRanges : selection.afterRanges;
  if (!ranges.some(([start, end]) => start <= line && line <= end)) {
    throw new Error(`--surrounding requires an exact changed line on the selected side: ${selector}`);
  }
}

function surroundingRanges(blob, anchor, changedRanges, admitted) {
  const lastRequestedLine = anchor + SURROUNDING_RADIUS;
  let lastLine = 0;
  let offset = 0;
  while (lastLine < lastRequestedLine && offset < blob.length) {
    lastLine += 1;
    const newline = blob.indexOf(10, offset);
    if (newline === -1) break;

    offset = newline + 1;
  }
  if (lastLine < anchor) {
    throw new Error("surrounding anchor is outside the committed source");
  }

  const ranges = [];
  for (let line = Math.max(1, anchor - SURROUNDING_RADIUS); line <= lastLine; line += 1) {
    if (
      changedRanges.some(([start, end]) => start <= line && line <= end) ||
      admitted.some((record) => record.startLine <= line && line <= record.endLine)
    ) {
      continue;
    }
    const lastRange = ranges.at(-1);
    if (lastRange && lastRange[1] + 1 === line) {
      lastRange[1] = line;
    } else {
      ranges.push([line, line]);
    }
  }
  return ranges;
}

async function readDeliveryHunks(root, { path, selection, delivery, deleted, beforeObject, afterObject, maxBytes }) {
  const { comparisonCommit, headCommit } = delivery;
  const { sourcePath, beforeRanges, afterRanges } = selection;
  validateHunkBlobs({ path, selection, delivery, deleted, beforeObject, afterObject });

  const after = afterObject ? await textBlob(root, afterObject) : null;
  const before = beforeObject === afterObject ? after : beforeObject ? await textBlob(root, beforeObject) : null;
  if (
    !beforeRanges.length &&
    !afterRanges.length &&
    beforeObject !== afterObject &&
    ((before?.length ?? 0) > 0 || (after?.length ?? 0) > 0)
  ) {
    throw new Error("changed source has no supported text hunk coordinates");
  }

  const afterSource = {
    path,
    state: "present",
    reference: `${headCommit}:${path}`,
    source: "changed-code",
  };
  const beforeSource = {
    path,
    state: "deleted",
    reference: `${comparisonCommit}:${sourcePath}`,
    source: "changed-code",
  };
  const budget = {
    remainingBytes: maxBytes,
    exceeded: `changed hunks exceed the ${maxBytes}-byte changed-source evidence limit`,
  };
  const records = [];
  appendExcerptRecords(records, after, afterRanges, afterSource, budget);
  appendExcerptRecords(records, before, beforeRanges, beforeSource, budget);
  if (!records.length) {
    return [{ path, state: "no-text-hunks", source: "changed-code" }];
  }
  return records;
}

function validateHunkBlobs({ path, selection, delivery, deleted, beforeObject, afterObject }) {
  const { sourcePath, beforeRanges, afterRanges } = selection;
  if (
    deleted !== !afterObject ||
    ((!afterObject || sourcePath !== path) && !beforeObject) ||
    (beforeRanges.length && !beforeObject) ||
    (afterRanges.length && !afterObject) ||
    (afterObject && !Object.hasOwn(delivery.lineRanges, path))
  ) {
    throw new Error("changed hunk metadata does not match the committed source paths");
  }
  if (beforeObject === afterObject && (beforeRanges.length || afterRanges.length)) {
    throw new Error("changed hunk metadata names ranges in identical source");
  }
}

function scopedRanges(ranges, path) {
  if (!ranges || typeof ranges !== "object" || Array.isArray(ranges)) {
    throw new Error("changed hunk range metadata is unavailable");
  }
  if (!Object.hasOwn(ranges, path)) return [];

  const selected = ranges[path];
  if (!Array.isArray(selected)) throw new Error("invalid changed hunk ranges");

  let last = 0;
  for (const range of selected) {
    if (
      !Array.isArray(range) ||
      range.length !== 2 ||
      !range.every(Number.isSafeInteger) ||
      range[0] <= last ||
      range[1] < range[0]
    ) {
      throw new Error("invalid changed hunk range coordinates");
    }
    last = range[1];
  }
  return selected;
}

async function readRevisionBlobs(root, revision, paths) {
  const pathsBySelectedAncestorCount = new Map();

  for (const path of paths) {
    // ls-tree expands a selected directory when a descendant is also selected
    // in that invocation. Put ancestors and descendants in separate batches.
    let selectedAncestorCount = 0;
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      if (paths.has(path.slice(0, slash))) {
        selectedAncestorCount++;
      }
    }

    let separatePaths = pathsBySelectedAncestorCount.get(selectedAncestorCount);
    if (!separatePaths) {
      separatePaths = [];
      pathsBySelectedAncestorCount.set(selectedAncestorCount, separatePaths);
    }
    separatePaths.push(path);
  }

  const blobs = new Map();

  for (const separatePaths of pathsBySelectedAncestorCount.values()) {
    let batch = new Set();
    let batchBytes = 0;

    for (const path of separatePaths) {
      const argumentBytes = Buffer.byteLength(path) + 1;
      if (argumentBytes > MAX_TREE_PATH_ARGUMENT_BYTES) {
        blobs.set(
          path,
          new Error(`changed hunk path exceeds the ${MAX_TREE_PATH_ARGUMENT_BYTES}-byte Git tree lookup limit`),
        );
        continue;
      }
      if (batchBytes + argumentBytes > MAX_TREE_PATH_ARGUMENT_BYTES || batch.size === MAX_TREE_BATCH_PATHS) {
        await readTreeBatch(root, revision, batch, blobs);
        batch = new Set();
        batchBytes = 0;
      }
      batch.add(path);
      batchBytes += argumentBytes;
    }

    if (batch.size) {
      await readTreeBatch(root, revision, batch, blobs);
    }
  }

  return blobs;
}

async function readTreeBatch(root, revision, batch, blobs) {
  let entries;
  try {
    const output = await deliveryGit(root, ["ls-tree", "-z", revision, "--", ...batch]);
    entries = parseTreeBatch(output, batch);
  } catch (error) {
    // Isolate failures from a particular path (or a platform argv limit)
    // without discarding metadata for unrelated paths in the same command.
    if (batch.size === 1) {
      const [path] = batch;
      let unavailableRevision = false;
      try {
        await deliveryGit(root, ["rev-parse", "--verify", "--quiet", `${revision}^{tree}`]);
      } catch (revisionError) {
        unavailableRevision = revisionError.code === 1;
      }
      let failure;
      if (unavailableRevision) {
        failure = new Error("required pinned Git tree is unavailable");
      } else {
        failure = new SemanticCaptureError("Could not capture pinned Git tree entries", { cause: error });
      }
      blobs.set(path, failure);
      return;
    }

    const paths = [...batch];
    const midpoint = Math.floor(paths.length / 2);
    await readTreeBatch(root, revision, new Set(paths.slice(0, midpoint)), blobs);
    await readTreeBatch(root, revision, new Set(paths.slice(midpoint)), blobs);
    return;
  }

  for (const [path, entry] of entries) {
    blobs.set(path, entry);
  }
}

function parseTreeBatch(output, batch) {
  const entries = new Map();

  for (const field of gitFields(output)) {
    const tab = field.indexOf("\t");
    const path = field.slice(tab + 1);
    if (tab === -1 || !batch.has(path)) {
      throw new Error("changed hunk source tree lookup did not return exact Git paths");
    }

    const match = /^100(?:644|755) blob ([a-f0-9]+)$/.exec(field.slice(0, tab));
    if (entries.has(path) || !match || !GIT_OBJECT_ID.test(match[1])) {
      entries.set(path, new Error(`changed hunk source is not a supported regular Git blob: ${path}`));
    } else {
      entries.set(path, match[1]);
    }
  }

  return entries;
}

function selectedBlob(blobs, path) {
  const entry = blobs.get(path);
  if (entry instanceof Error) {
    throw entry;
  }
  return entry ?? null;
}

async function textBlob(root, object) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const options = {
    cwd: root,
    env: { ...inherited, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
    encoding: "buffer",
    maxBuffer: MAX_BLOB_SCAN_BYTES,
    timeout: 5_000,
  };
  let stdout;
  try {
    ({ stdout } = await execFileAsync("git", ["cat-file", "blob", object], options));
  } catch (error) {
    if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new Error(`committed source exceeds the ${MAX_BLOB_SCAN_BYTES}-byte hunk scan limit`, { cause: error });
    }
    if (typeof error?.code === "number") {
      try {
        await execFileAsync("git", ["cat-file", "-e", object], options);
      } catch (existenceError) {
        if (existenceError.code === 1) {
          throw new Error("required committed source blob is unavailable", { cause: existenceError });
        }
      }
    }
    throw new SemanticCaptureError("Could not capture committed source blob", { cause: error });
  }
  if (stdout.includes(0) || !isUtf8(stdout)) {
    throw new Error("changed hunk source is binary or is not UTF-8 text");
  }
  return stdout;
}

function appendExcerptRecords(records, blob, ranges, identity, budget) {
  function appendChunk(startLine, endLine, startOffset, endOffset) {
    const content = blob.toString("utf8", startOffset, endOffset).replaceAll("\r\n", "\n");
    records.push({
      ...identity,
      partial: true,
      startLine,
      endLine,
      content,
    });
  }

  function outsideSource(lastLine) {
    return budget.outOfBounds?.(lastLine) ?? new Error("changed hunk coordinates are outside the committed source");
  }

  let line = 1;
  let offset = 0;
  for (const [startLine, endLine] of ranges) {
    while (line < startLine) {
      const newline = blob.indexOf(10, offset);
      if (newline === -1) {
        throw outsideSource(offset < blob.length ? line : line - 1);
      }
      offset = newline + 1;
      line += 1;
    }

    let chunkStartLine = startLine;
    let chunkStartOffset = offset;
    let chunkBytes = 0;
    let contentEnd = offset;
    while (line <= endLine) {
      if (offset >= blob.length) {
        throw outsideSource(line - 1);
      }

      const newline = blob.indexOf(10, offset);
      const lineEnd = newline === -1 ? blob.length : newline;
      const crlf = newline !== -1 && blob[lineEnd - 1] === 13;
      const lineContentEnd = crlf ? lineEnd - 1 : lineEnd;
      const lineBytes = lineContentEnd - offset;
      if (lineBytes > MAX_FILE_EVIDENCE_BYTES) {
        throw new Error(`changed source line ${line} exceeds the ${MAX_FILE_EVIDENCE_BYTES}-byte hunk chunk limit`);
      }

      // Count the same LF-normalized hunk bytes regardless of where records split.
      budget.remainingBytes -= lineBytes + (line === startLine ? 0 : 1);
      if (budget.remainingBytes < 0) {
        throw new Error(budget.exceeded);
      }

      if (line > chunkStartLine && chunkBytes + 1 + lineBytes > MAX_FILE_EVIDENCE_BYTES) {
        appendChunk(chunkStartLine, line - 1, chunkStartOffset, contentEnd);
        chunkStartLine = line;
        chunkStartOffset = offset;
        chunkBytes = 0;
      }
      chunkBytes += lineBytes + (line === chunkStartLine ? 0 : 1);
      contentEnd = lineContentEnd;
      offset = newline === -1 ? blob.length : newline + 1;
      line += 1;
    }
    appendChunk(chunkStartLine, endLine, chunkStartOffset, contentEnd);
  }
}

export default prepareDeliveryHunks;
