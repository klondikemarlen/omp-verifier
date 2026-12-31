import { normalizedProjectPath } from "#root/omp-plugin/semantic-project-source.js";

export class InvalidSemanticCitation extends Error {
  constructor(message, index, options) {
    super(message, options);
    this.index = index;
  }
}

export function validateSemanticCitations(citations, context) {
  if (!Array.isArray(citations) || citations.length === 0)
    throw new InvalidSemanticCitation("PASS and FAIL assessments require at least one citation");
  const records = new Map();
  for (const group of [
    context.changedCode,
    context.callers,
    context.siblings,
    context.projectGuidance,
    context.targetedContext,
    context.externalContext,
  ]) {
    if (Array.isArray(group)) {
      for (const record of group) {
        if (!record.content) continue;
        const excerpts = records.get(record.path) ?? [];
        excerpts.push(record);
        records.set(record.path, excerpts);
      }
    }
  }

  return citations.map((citation, index) => {
    if (!citation || typeof citation !== "object" || Array.isArray(citation)) {
      throw new InvalidSemanticCitation(`citations[${index}] must be an object`, index);
    }
    const path = citationPath(citation, context, index);
    if (!Number.isInteger(citation.line) || citation.line < 1) {
      throw new InvalidSemanticCitation(`citations[${index}].line must be a positive integer`, index);
    }
    if (typeof citation.quote !== "string" || !citation.quote.trim() || citation.quote.length > 2_000) {
      throw new InvalidSemanticCitation(
        `citations[${index}].quote must be a non-empty excerpt no longer than 2,000 characters`,
        index,
      );
    }
    const hunkScoped = Boolean(context.deliveryIdentity);
    const citationState = hunkScoped || context.editComparison ? citation.state : undefined;
    if (citationState !== undefined && citationState !== "present" && citationState !== "deleted") {
      throw new InvalidSemanticCitation(`citations[${index}].state must be "present" or "deleted"`, index);
    }
    const excerpts = records.get(path);
    if (!excerpts) {
      throw new InvalidSemanticCitation(`citation ${path}:${citation.line} is not in the captured evidence`, index);
    }
    const quote = citation.quote.replaceAll("\r\n", "\n");
    const quoteLines = quote.split("\n");
    const matches = excerpts.filter((excerpt) => {
      if (citationState !== undefined && excerpt.state !== citationState) return false;

      const capturedLine = citation.line - (excerpt.startLine ?? 1);
      if (capturedLine < 0) return false;
      const actualLines = excerpt.content.split(/\r?\n/).slice(capturedLine, capturedLine + quoteLines.length);
      return actualLines.length === quoteLines.length && actualLines.join("\n").includes(quote);
    });
    if (context.editComparison && matches.some((match) => match.state !== matches[0].state)) {
      throw new InvalidSemanticCitation(
        `citation ${path}:${citation.line} requires state "present" or "deleted" to identify the captured side`,
        index,
      );
    }
    let hunk;
    if (hunkScoped) {
      const hunks = matches.filter(
        (match) =>
          (match.source === "changed-code" || match.source === "supporting-hunk") && match.reference && match.endLine,
      );
      hunk = hunks[0];
      if (hunks.some((match) => match.state !== hunk.state)) {
        throw new InvalidSemanticCitation(
          `citation ${path}:${citation.line} requires state "present" or "deleted" to identify the captured side`,
          index,
        );
      }
    }
    const pinnedExcerpt =
      context.supportHeadCommit &&
      matches.find(
        (match) => match.source === "supporting-hunk" && match.reference === `${context.supportHeadCommit}:${path}`,
      );
    const record = hunk ?? pinnedExcerpt ?? matches[0];
    if (!record) {
      throw new InvalidSemanticCitation(
        `citation ${path}:${citation.line} does not match the captured source excerpt`,
        index,
      );
    }
    return {
      path,
      line: citation.line,
      quote: citation.quote,
      ...(record.state === "deleted" ? { state: "deleted" } : {}),
      ...(hunk || pinnedExcerpt ? { reference: record.reference } : {}),
      ...(record.source === "supporting-hunk" ? { source: record.source } : {}),
    };
  });
}

function citationPath(citation, context, index) {
  if (context.externalContext?.some((record) => record.path === citation.path)) return citation.path;

  try {
    return normalizedProjectPath(citation.path, `citations[${index}].path`);
  } catch (error) {
    throw new InvalidSemanticCitation(error.message, index, { cause: error });
  }
}

export default validateSemanticCitations;
