import { posix } from "node:path";

import { marked } from "marked";

export function draftReferenceGuide(path) {
  return /^docs\/references\/[\w.-]+\.md$/.test(path);
}

export function referencedDraftGuides(projectGuidance) {
  const paths = new Set();
  if (!Array.isArray(projectGuidance)) return paths;

  for (const { path, content } of projectGuidance) {
    if (typeof content !== "string") continue;

    // Only explicit, local Markdown link targets or inline code paths can admit guide source.
    const tokens = marked.lexer(content);
    marked.walkTokens(tokens, (token) => {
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
