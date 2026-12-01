function reviewEvidenceContexts(payload) {
  return payload.continuation?.batches.map(batch => batch.context) ?? [payload.context];
}

function addsPinnedLines(excerpt, previousContexts, includeChangedHunks) {
  if (!excerpt.content?.trim()) {
    return false;
  }

  const { path, state, reference, startLine, endLine } = excerpt;
  const priorExcerpts = [];
  const overlaps = record => record.path === path && record.state === state
    && record.reference === reference && typeof record.content === "string"
    && record.startLine <= endLine && record.endLine >= startLine;
  for (const context of previousContexts) {
    for (const record of context.targetedContext) {
      if (record.source === "supporting-hunk" && (includeChangedHunks || record.selector) && overlaps(record)) {
        priorExcerpts.push(record);
      }
    }
    if (includeChangedHunks) {
      for (const record of context.changedCode) {
        if (overlaps(record)) {
          priorExcerpts.push(record);
        }
      }
    }
  }
  if (!priorExcerpts.length) {
    return true;
  }

  return excerpt.content.split("\n").some((text, offset) => {
    const line = startLine + offset;
    return text.trim() && !priorExcerpts.some(record => record.startLine <= line && line <= record.endLine);
  });
}

export function requireNewExternalEvidence(previous, next, selectors) {
  const prior = reviewEvidenceContexts(previous).flatMap(context => context.externalContext ?? []);
  const admitted = reviewEvidenceContexts(next).flatMap(context => context.externalContext ?? []);
  let addsLines = false;
  for (const selector of selectors) {
    const record = admitted.find(source => source.selector === selector && typeof source.content === "string");
    if (!record) {
      const unavailable = admitted.find(source => source.selector === selector);
      throw new Error(`cannot admit ${selector}: ${unavailable?.reason ?? "missing public dependency evidence"}`);
    }
    const covered = prior.filter(source => source.path === record.path && typeof source.content === "string");
    if (record.content.split("\n").some((text, index) => {
      const line = record.startLine + index;
      return text.trim() && !covered.some(source => source.startLine <= line && line <= source.endLine);
    })) {
      addsLines = true;
    }
  }
  if (!addsLines) {
    throw new Error("No new public dependency lines were admitted; the previous request was retained");
  }
}

export function requireAdmittedPinnedSupport(previous, next, newSelectors, completed) {
  const hasNewRanges = newSelectors.some(({ kind }) => kind === "range");
  const optionsBySelector = new Map(newSelectors.map(({ selector, kind }) => [selector, kind]));
  const unavailable = new Set();
  const previousContexts = reviewEvidenceContexts(previous);
  let canRenew = hasNewRanges && !completed;
  for (const context of reviewEvidenceContexts(next)) {
    for (const record of context.targetedContext) {
      const kind = optionsBySelector.get(record.selector);
      if (!kind) {
        continue;
      }
      if (record.reason) {
        if (kind === "range") {
          throw new Error(`cannot select --supporting-range ${record.selector}: ${record.reason}`);
        }
        unavailable.add(`${record.selector}: ${record.reason}`);
      } else if (!canRenew) {
        canRenew = addsPinnedLines(record, previousContexts, kind === "range");
      }
    }
  }
  if (canRenew) return;

  const details = unavailable.size ? ` ${[...unavailable].join("; ")}` : "";
  const evidence = hasNewRanges ? "pinned supporting" : "surrounding";
  throw new Error(`No new ${evidence} source lines were admitted; the previous request was retained.${details}`);
}
