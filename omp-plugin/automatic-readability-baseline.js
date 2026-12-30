import { codeFile } from "#root/omp-plugin/semantic-source-candidates.js";
import {
  MAX_INVENTORY_FILE_BYTES,
  pinnedProjectSource,
  readDeliveryProjectText,
} from "#root/omp-plugin/semantic-project-source.js";

export async function readabilityBaseline(root, before, tracked) {
  const drafts = new Map();
  let remaining = MAX_INVENTORY_FILE_BYTES;
  for (const path of before.paths.keys()) {
    if (!codeFile(path)) continue;

    const file = await readDeliveryProjectText(root, path, remaining);
    if (file.missing) {
      drafts.set(path, null);
    } else {
      drafts.set(path, file.content);
      remaining -= file.size ?? 0;
    }
  }
  const indexed = new Set(tracked);
  const snapshot = { root, drafts, indexed, head: before.head };
  return {
    draft: (path) => drafts.get(path),
    startingSource: (path) => startingSource(snapshot, path),
  };
}

export function readabilityComparison(baseline) {
  if (!baseline) return;

  let remaining = MAX_INVENTORY_FILE_BYTES;
  return {
    async source(path) {
      const content = await baseline.startingSource(path);
      if (typeof content === "string") {
        remaining -= Buffer.byteLength(content);
      }
      if (remaining < 0) return;

      return content;
    },
    kind: "readability",
    baseline: "Starting draft for dirty paths; starting Git commit for clean paths.",
  };
}

async function startingSource({ root, drafts, indexed, head }, path) {
  if (!codeFile(path)) return;
  // A failed draft read must never fall back to an older committed version.
  if (drafts.has(path)) return drafts.get(path);
  if (!indexed.has(path)) return null;
  if (!head) return;

  const source = await pinnedProjectSource(root, head, path, MAX_INVENTORY_FILE_BYTES);
  return source?.content;
}
