import { hasExactGitPathSegments, InvalidSupportingRange } from "#root/omp-plugin/semantic-delivery-hunks.js";
import { normalizedProjectPath } from "#root/omp-plugin/semantic-project-source.js";
import { SemanticCaptureError } from "#root/omp-plugin/semantic-capture-error.js";

const MAX_SURROUNDING_SELECTORS = 8;
const MAX_SUPPORTING_RANGES = 8;
const MAX_SUPPORTING_RANGE_LINES = 64;
const MAX_PINNED_SUPPORT_BYTES = 16_000;
const SURROUNDING_SELECTOR = /^(present|deleted):([\s\S]+)#L([1-9][0-9]*)$/;
const SUPPORTING_RANGE = /^([\s\S]+)#L([1-9][0-9]*)-L([1-9][0-9]*)$/;

export function requestedPinnedSupport(surroundingPaths, supportingRanges) {
  if (!Array.isArray(surroundingPaths)) {
    throw new Error("surroundingPaths must be an array of exact side:path#line selectors");
  }
  if (!Array.isArray(supportingRanges) || supportingRanges.length > MAX_SUPPORTING_RANGES) {
    throw new Error(`--supporting-range allows at most ${MAX_SUPPORTING_RANGES} selectors`);
  }

  return [
    ...surroundingPaths.map((selector) => ({
      kind: "surrounding",
      selector,
    })),
    ...supportingRanges.map((selector) => ({
      kind: "range",
      selector,
    })),
  ];
}

export function retainedPinnedSupport(scope) {
  return scope?.pinnedSupportSelectors ?? requestedPinnedSupport(scope?.surroundingPaths ?? [], []);
}

export function pinnedSupportScope(selectors = []) {
  if (selectors.some(({ kind }) => kind === "range")) {
    return {
      pinnedSupportSelectors: selectors,
    };
  }
  if (selectors.length) {
    // Preserve retained surrounding-only requests and their continuation fingerprints.
    return {
      surroundingPaths: selectors.map(({ selector }) => selector),
    };
  }
  return {};
}

export function selectPinnedSupport(selectors, changedPaths, { hunkScoped, supportHeadCommit }) {
  const counts = {
    surrounding: 0,
    range: 0,
  };
  const seen = {
    surrounding: new Set(),
    range: new Set(),
  };
  const selections = [];
  for (const request of selectors) {
    const { kind, selector } = request;
    const flag = kind === "range" ? "--supporting-range" : "--surrounding";
    const limit = kind === "range" ? MAX_SUPPORTING_RANGES : MAX_SURROUNDING_SELECTORS;
    if (++counts[kind] > limit) {
      throw new Error(`${flag} allows at most ${limit} selectors`);
    }
    if (!hunkScoped && kind !== "range") {
      throw new Error(`${flag} requires a pinned commit or final hunk review`);
    }
    if (!hunkScoped && !supportHeadCommit) {
      throw new Error(`${flag} requires a pinned file, commit or final hunk review`);
    }

    const seenSelectors = seen[kind];
    if (seenSelectors.has(selector)) {
      continue;
    }
    seenSelectors.add(selector);
    let selection;
    if (kind === "range") {
      selection = exactSupportingRange(selector);
      if (supportHeadCommit && changedPaths.includes(selection.path)) {
        throw new InvalidSupportingRange(selector, "selects the reviewed file itself; cite its captured draft instead");
      }
    } else {
      selection = surroundingAnchor(selector, changedPaths);
    }
    selections.push(selection);
  }
  return selections;
}

function surroundingAnchor(selector, changedPaths) {
  const match = typeof selector === "string" && SURROUNDING_SELECTOR.exec(selector);
  if (!match || match[0] !== selector || !Number.isSafeInteger(Number(match[3]))) {
    throw new Error("--surrounding requires '<present|deleted>:<exact-selected-path>#L<changed-line>'");
  }

  const [, state, path, line] = match;
  if (
    normalizedProjectPath(path, "surrounding path") !== path ||
    !hasExactGitPathSegments(path) ||
    !changedPaths.includes(path)
  ) {
    throw new Error(`--surrounding requires an exact selected changed path: ${selector}`);
  }
  return {
    kind: "surrounding",
    selector,
    path,
    state,
    line: Number(line),
  };
}

function exactSupportingRange(selector) {
  const match = typeof selector === "string" && SUPPORTING_RANGE.exec(selector);
  if (!match || match[0] !== selector) {
    throw new Error("--supporting-range requires '<exact/repo/path#Lstart-Lend>'");
  }

  const [, path, start, end] = match;
  const startLine = Number(start);
  const endLine = Number(end);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || endLine < startLine) {
    throw new Error(`--supporting-range requires ascending positive line coordinates: ${selector}`);
  }
  if (endLine - startLine >= MAX_SUPPORTING_RANGE_LINES) {
    throw new InvalidSupportingRange(selector, `exceeds the ${MAX_SUPPORTING_RANGE_LINES}-line limit`);
  }
  if (normalizedProjectPath(path, "--supporting-range path") !== path || !hasExactGitPathSegments(path)) {
    throw new Error(`--supporting-range requires an exact repository-relative path: ${selector}`);
  }
  return {
    kind: "range",
    selector,
    path,
    startLine,
    endLine,
  };
}

export async function capturePinnedSupport(
  { selectors, readPinnedSupport, sourceByteLimit, targetedContext, missingContextPaths },
  budget,
) {
  let remainingBytes = MAX_PINNED_SUPPORT_BYTES;
  const bytesByPath = new Map();
  for (const selection of selectors) {
    const { path, selector } = selection;
    const usedPathBytes = bytesByPath.get(path) ?? 0;
    const maxBytes = Math.min(sourceByteLimit - usedPathBytes, remainingBytes);
    let reason;
    let records;
    try {
      records = await readPinnedSupport(selection, maxBytes, targetedContext);
    } catch (error) {
      if (error instanceof InvalidSupportingRange || error instanceof SemanticCaptureError) throw error;

      if (selection.kind === "range") {
        throw new Error(`cannot select --supporting-range ${selector}: ${error.message}`, {
          cause: error,
        });
      }
      reason = error.message;
      records = [];
    }

    let admittedBytes = 0;
    for (const record of records) {
      const recordCount = targetedContext.length;
      if (!budget.admit(targetedContext, record, { expandRequiredCapacity: false })) {
        reason = budget.lastRejectionReason;
        break;
      }
      if (targetedContext.length !== recordCount) {
        admittedBytes += Buffer.byteLength(record.content);
      }
    }
    bytesByPath.set(path, usedPathBytes + admittedBytes);
    remainingBytes -= admittedBytes;

    if (reason) {
      targetedContext.push({
        path,
        source: "supporting-hunk",
        selector,
        ...(selection.kind === "range" ? { kind: selection.kind } : {}),
        state: "unavailable",
        reason,
      });
      if (!missingContextPaths.includes(path)) missingContextPaths.push(path);
    }
  }
}

export default capturePinnedSupport;
