import { hasExactGitPathSegments } from "#root/omp-plugin/semantic-delivery-hunks.js";
import { normalizedProjectPath } from "#root/omp-plugin/semantic-project-source.js";

const MAX_SURROUNDING_SELECTORS = 8;
const MAX_SURROUNDING_BYTES = 16_000;
const SURROUNDING_SELECTOR = /^(present|deleted):([\s\S]+)#L([1-9][0-9]*)$/;

export function selectSurroundingPaths(selectors, changedPaths, hunkScoped) {
  if (!Array.isArray(selectors) || selectors.length > MAX_SURROUNDING_SELECTORS) {
    throw new Error(`--surrounding allows an array of at most ${MAX_SURROUNDING_SELECTORS} selectors`);
  }
  if (!selectors.length) return [];

  if (!hunkScoped) {
    throw new Error("--surrounding requires a pinned commit or final hunk review");
  }

  return [...new Set(selectors)].map(selector => {
    const match = typeof selector === "string" && SURROUNDING_SELECTOR.exec(selector);
    if (!match || match[0] !== selector || !Number.isSafeInteger(Number(match[3]))) {
      throw new Error("--surrounding requires '<present|deleted>:<exact-selected-path>#L<changed-line>'");
    }

    const [, state, path, line] = match;
    if (normalizedProjectPath(path, "surrounding path") !== path
      || !hasExactGitPathSegments(path) || !changedPaths.includes(path)) {
      throw new Error(`--surrounding requires an exact selected changed path: ${selector}`);
    }
    return {
      selector,
      path,
      state,
      line: Number(line),
    };
  });
}

export async function captureSurroundingHunks({ selectors, readSurrounding, sourceByteLimit, targetedContext, missingContextPaths }, budget) {
  let remainingBytes = MAX_SURROUNDING_BYTES;
  const bytesByPath = new Map();
  for (const selection of selectors) {
    const { path, selector } = selection;
    const usedPathBytes = bytesByPath.get(path) ?? 0;
    const maxBytes = Math.min(sourceByteLimit - usedPathBytes, remainingBytes);
    let reason;
    let records;
    try {
      records = await readSurrounding(selection, maxBytes, targetedContext);
    } catch (error) {
      reason = error.message;
      records = [];
    }

    let admittedBytes = 0;
    for (const record of records) {
      if (!budget.admit(targetedContext, record, { expandRequiredCapacity: false })) {
        reason = budget.lastRejectionReason;
        break;
      }
      admittedBytes += Buffer.byteLength(record.content);
    }
    bytesByPath.set(path, usedPathBytes + admittedBytes);
    remainingBytes -= admittedBytes;

    if (reason) {
      targetedContext.push({
        path,
        source: "supporting-hunk",
        selector,
        state: "unavailable",
        reason,
      });
      if (!missingContextPaths.includes(path)) missingContextPaths.push(path);
    }
  }
}

export default captureSurroundingHunks;
