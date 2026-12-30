import { posix } from "node:path";

export function draftReferenceGuide(path) {
  return /^docs\/references\/[\w.-]+\.md$/.test(path);
}

export function referencedDraftGuides(projectGuidance) {
  const paths = new Set();
  if (!Array.isArray(projectGuidance)) return paths;

  for (const { path, content } of projectGuidance) {
    if (typeof content !== "string") continue;

    // Only explicit, local Markdown link targets or inline code paths can admit guide source.
    const references = /`([^`\s]+)`|(?<![!\\])\[[^[\]\n]*\]\((?:<([^\s<>]+)>|([^\s()<>]+))(?:\s+"[^"\n]*")?\)/g;
    for (const match of content.matchAll(references)) {
      const target = (match[1] ?? match[2] ?? match[3]).split("#", 1)[0];
      if (target.startsWith("/") || target.includes(":")) continue;

      if (match[1] && draftReferenceGuide(target)) {
        paths.add(target);
        continue;
      }

      const relative = posix.join(posix.dirname(path), target);
      if (draftReferenceGuide(relative)) {
        paths.add(relative);
      }
    }
  }
  return paths;
}
