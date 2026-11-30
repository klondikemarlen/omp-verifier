import { isUtf8 } from "node:buffer";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { MAX_FILE_EVIDENCE_BYTES, normalizedProjectPath } from "#root/omp-plugin/semantic-project-source.js";

const execFileAsync = promisify(execFile);
const MAX_BLOB_SCAN_BYTES = 8_000_000;
const GIT_OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_TREE_PATH_ARGUMENT_BYTES = 96_000;
// With at most one record per exact path and less than 80 bytes of metadata
// per record, this also keeps each response well below deliveryGit's buffer.
const MAX_TREE_BATCH_PATHS = 2_000;

export async function prepareDeliveryHunks(root, { changedPaths, supportingPaths, delivery }) {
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
          throw new Error(`rename destination ${renamedTo} is outside this check's selected paths; its hunks cannot be reviewed under the old name`);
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
      if (sourcePath !== path
        && (normalizedProjectPath(sourcePath, "rename source") !== sourcePath || !hasExactGitPathSegments(sourcePath))) {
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

  const comparisonBlobs = await readRevisionBlobs(root, comparisonCommit, comparisonPaths);
  const headBlobs = await readRevisionBlobs(root, headCommit, headPaths);

  return async function readHunks(path, maxBytes) {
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
  };
}

// Callers use normalizedProjectPath to enforce the project boundary first.
export function hasExactGitPathSegments(path) {
  return path.isWellFormed() && !path.includes("\0") && !path.split("/").some(part => !part || part === ".");
}

async function readDeliveryHunks(root, { path, selection, delivery, deleted, beforeObject, afterObject, maxBytes }) {
  const { comparisonCommit, headCommit, lineRanges } = delivery;
  const { sourcePath, beforeRanges, afterRanges } = selection;
  if (deleted !== !afterObject || ((!afterObject || sourcePath !== path) && !beforeObject)
    || (beforeRanges.length && !beforeObject) || (afterRanges.length && !afterObject)
    || (afterObject && !Object.hasOwn(lineRanges, path))) {
    throw new Error("changed hunk metadata does not match the committed source paths");
  }
  if (beforeObject === afterObject && (beforeRanges.length || afterRanges.length)) {
    throw new Error("changed hunk metadata names ranges in identical source");
  }

  const after = afterObject ? await textBlob(root, afterObject) : null;
  const before = beforeObject === afterObject ? after : beforeObject ? await textBlob(root, beforeObject) : null;
  if (!beforeRanges.length && !afterRanges.length && beforeObject !== afterObject
    && ((before?.length ?? 0) > 0 || (after?.length ?? 0) > 0)) {
    throw new Error("changed source has no supported text hunk coordinates");
  }

  const afterSource = {
    path,
    state: "present",
    reference: `${headCommit}:${path}`,
  };
  const beforeSource = {
    path,
    state: "deleted",
    reference: `${comparisonCommit}:${sourcePath}`,
  };
  const budget = { remainingBytes: maxBytes, maxBytes };
  const records = [];
  appendExcerptRecords(records, after, afterRanges, afterSource, budget);
  appendExcerptRecords(records, before, beforeRanges, beforeSource, budget);
  if (!records.length) {
    return [{ path, state: "no-text-hunks", source: "changed-code" }];
  }
  return records;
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
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)
      || range[0] <= last || range[1] < range[0]) {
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
        blobs.set(path, new Error(`changed hunk path exceeds the ${MAX_TREE_PATH_ARGUMENT_BYTES}-byte Git tree lookup limit`));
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
      blobs.set(path, error);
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
  let stdout;
  try {
    ({ stdout } = await execFileAsync("git", ["cat-file", "blob", object], {
      cwd: root,
      env: { ...inherited, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" },
      encoding: "buffer",
      maxBuffer: MAX_BLOB_SCAN_BYTES,
      timeout: 5_000,
    }));
  } catch (error) {
    if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new Error(`committed source exceeds the ${MAX_BLOB_SCAN_BYTES}-byte hunk scan limit`, { cause: error });
    }
    throw new Error("required committed source blob is unavailable", { cause: error });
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
      source: "changed-code",
      partial: true,
      startLine,
      endLine,
      content,
    });
  }

  let line = 1;
  let offset = 0;
  for (const [startLine, endLine] of ranges) {
    while (line < startLine) {
      const newline = blob.indexOf(10, offset);
      if (newline === -1) {
        throw new Error("changed hunk coordinates are outside the committed source");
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
        throw new Error("changed hunk coordinates are outside the committed source");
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
        throw new Error(`changed hunks exceed the ${budget.maxBytes}-byte changed-source evidence limit`);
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
