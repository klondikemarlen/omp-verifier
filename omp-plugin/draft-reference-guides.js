import { posix } from "node:path";

import { marked } from "marked";

export function draftReferenceGuide(path) {
  return /^docs\/references\/[\w.-]+\.md$/.test(path);
}

function* capturedGuidance({ projectGuidance, guidanceRequirements = [], changedCode = [] }) {
  if (Array.isArray(projectGuidance)) {
    yield* projectGuidance;
  }

  // A changed binding guide is stored once, alongside the other selected files.
  for (const record of changedCode) {
    if (record.state !== "present" || record.partial) continue;
    if (guidanceRequirements.some(({ path }) => path === record.path)) {
      yield record;
    }
  }
}

export function referencedDraftGuides(context) {
  const paths = new Set();
  for (const { path, content } of capturedGuidance(context)) {
    if (typeof content !== "string") continue;

    // Only explicit, local Markdown link targets or inline code paths can admit guide source.
    const tokens = marked.lexer(content);
    marked.walkTokens(tokens, (token) => {
      // Marked walks children after this callback. Alt text is not navigable guidance.
      if (token.type === "image") {
        token.tokens = [];
        return;
      }
      if (token.type !== "link" && token.type !== "codespan") return;

      const reference = token.type === "link" ? token.href : token.text;
      const target = reference.split("#", 1)[0];
      if (target.startsWith("/") || target.includes(":")) return;

      if (token.type === "codespan" && draftReferenceGuide(target)) {
        paths.add(target);
        return;
      }

      const relative = posix.join(posix.dirname(path), target);
      if (draftReferenceGuide(relative)) {
        paths.add(relative);
      }
    });
  }
  return paths;
}
