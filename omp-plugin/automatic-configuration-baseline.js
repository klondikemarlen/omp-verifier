import { captureReadFailure } from "#root/omp-plugin/automatic-review-issue.js";
import { MAX_FILE_EVIDENCE_BYTES, readDeliveryProjectText } from "#root/omp-plugin/semantic-project-source.js";

export async function configurationBaseline(root, before, tracked, maxPaths) {
  // A clean checkout can still differ from Git after smudge or EOL conversion.
  const files = new Map();
  for (const path of [...before.paths.keys(), ...tracked]) {
    if (files.has(path) || !configurationPath(path)) continue;
    if (files.size === maxPaths) return { unavailable: true, maxPaths };

    const file = await readDeliveryProjectText(root, path, MAX_FILE_EVIDENCE_BYTES);
    let baseline = null;
    if (!file.missing) {
      baseline = captureReadFailure(path, file) ?? file.content;
    }
    files.set(path, baseline);
  }
  return { files };
}

export function configurationComparison(baseline) {
  if (!baseline) {
    return {
      missing: "Configuration review needs an explicit turn intent and baseline",
      nextCheck: "Start the edit prompt with 'Verifier intent: …' or review the comparison explicitly with a handoff.",
    };
  }
  if (baseline.unavailable) {
    return {
      missing: `Configuration baseline exceeds ${baseline.maxPaths} paths. A new pre-edit snapshot is required.`,
      needsBaseline: true,
    };
  }

  return {
    kind: "configuration",
    source(path) {
      if (!configurationPath(path)) return;
      if (!baseline.files.has(path)) return null;

      const draft = baseline.files.get(path);
      if (draft instanceof Error) throw draft;
      return draft;
    },
  };
}

function configurationPath(path) {
  return /\.ya?ml$/.test(path) || path === "omp-plugins.json";
}
