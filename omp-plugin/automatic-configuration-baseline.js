import { MAX_FILE_EVIDENCE_BYTES, readDeliveryProjectText } from "#root/omp-plugin/semantic-project-source.js";

export async function configurationBaseline(root, before, tracked, maxPaths) {
  // A clean checkout can still differ from Git after smudge or EOL conversion.
  const files = new Map();
  for (const path of [...before.paths.keys(), ...tracked]) {
    if (files.has(path) || !configurationPath(path)) continue;
    if (files.size === maxPaths) return { unavailable: true, maxPaths };

    const file = await readDeliveryProjectText(root, path, MAX_FILE_EVIDENCE_BYTES);
    files.set(path, file.missing ? null : file.content);
  }
  return { files };
}

export function configurationComparison(baseline, paths) {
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

  const sources = new Map();
  for (const path of paths) {
    const content = baseline.files.has(path) ? baseline.files.get(path) : null;
    if (!configurationPath(path) || content === undefined) {
      return { missing: `Incomplete configuration comparison for ${path}` };
    }
    sources.set(path, content);
  }
  return { sources, kind: "configuration" };
}

function configurationPath(path) {
  return /\.ya?ml$/.test(path) || path === "omp-plugins.json";
}
