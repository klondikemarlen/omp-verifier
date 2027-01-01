import { captureReadFailure } from "#root/omp-plugin/automatic-review-issue.js";
import { deliveryGit } from "#root/omp-plugin/delivery-git.js";
import { codeFile } from "#root/omp-plugin/semantic-source-candidates.js";
import {
  MAX_INVENTORY_FILE_BYTES,
  pinnedProjectSource,
  readDeliveryProjectText,
} from "#root/omp-plugin/semantic-project-source.js";

export async function sourceBaseline(root, before) {
  const drafts = new Map();
  let remaining = MAX_INVENTORY_FILE_BYTES;
  // Preserve the code budget before admitting other fixture formats.
  for (const [path, fingerprint] of codeFirst(before.paths)) {
    if (fingerprint === null) {
      drafts.set(path, null);
      continue;
    }
    if (!remaining) {
      drafts.set(path, undefined);
      continue;
    }

    const file = await readDeliveryProjectText(root, path, remaining);
    drafts.set(path, captureReadFailure(path, file) ?? file.content);
    remaining -= file.size ?? 0;
  }
  const snapshot = { root, drafts, head: before.head };
  return {
    draft: (path) => readDraft(drafts, path),
    startingSource: (path) => startingSource(snapshot, path),
  };
}

function* codeFirst(paths) {
  for (const entry of paths) {
    if (codeFile(entry[0])) {
      yield entry;
    }
  }
  for (const entry of paths) {
    if (!codeFile(entry[0])) {
      yield entry;
    }
  }
}

export function sourceComparison(baseline, kind) {
  let remaining = MAX_INVENTORY_FILE_BYTES;
  return {
    async source(path) {
      const content = await baseline.startingSource(path);
      if (typeof content === "string") {
        remaining -= Buffer.byteLength(content);
      }
      if (remaining >= 0) {
        return content;
      }
    },
    kind,
    baseline: "Starting draft for dirty paths; starting Git commit for clean paths.",
  };
}

function readDraft(drafts, path) {
  const draft = drafts.get(path);
  if (draft instanceof Error) throw draft;
  return draft;
}

async function startingSource({ root, drafts, head }, path) {
  // A failed draft read must never fall back to an older committed version.
  if (drafts.has(path)) {
    return readDraft(drafts, path);
  }
  if (!head) {
    return null;
  }

  // Consult the immutable starting tree on demand rather than listing the index every turn.
  const entry = await deliveryGit(root, ["ls-tree", "-z", head, "--", path]);
  if (!entry || entry.startsWith("040000 tree ")) {
    return null;
  }
  if (/^100(?:644|755) blob /.test(entry)) {
    const source = await pinnedProjectSource(root, head, path, MAX_INVENTORY_FILE_BYTES);
    return source?.content;
  }
}
