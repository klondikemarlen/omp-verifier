import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { hasExactGitPathSegments } from "#root/omp-plugin/semantic-delivery-hunks.js";

const MAX_LOCATIONS = 32;

// Return coordinates only. Source must still pass the normal range and citation checks.
async function matchingLines(root, head, literal) {
  let output;
  try {
    output = await deliveryGit(root, [
      "--no-lazy-fetch",
      "grep",
      "--no-textconv",
      "--no-color",
      "--threads=1",
      "-I",
      "-n",
      "-z",
      "-o",
      "-F",
      "-e",
      literal,
      head,
      "--",
    ]);
  } catch (error) {
    if (error.code === 1 && !error.stderr?.length) return [];
    throw new Error("Pinned text search incomplete; narrow the literal or check local Git objects", { cause: error });
  }

  const matches = [];
  const records = /([^\0]+)\0(\d+)\0[^\n]*\n/gy;
  while (records.lastIndex < output.length) {
    const match = records.exec(output);
    if (!match || !match[1].startsWith(`${head}:`)) {
      throw new Error("Unsupported Git search output");
    }
    const path = match[1].slice(head.length + 1);
    const line = Number(match[2]);
    const last = matches.at(-1);
    if (last?.path === path && last.line === line) continue;
    if (hasExactGitPathSegments(path)) matches.push({ path, line });
    if (matches.length > MAX_LOCATIONS) break;
  }
  return matches;
}

export async function findPinnedSupport({ scope, check, requestId }, literal) {
  const head = scope.supportHeadCommit ?? scope.automatic?.delivery?.headCommit;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw new Error("No pinned head for supporting evidence");
  if (typeof literal !== "string" || !literal.trim() || /\p{Cc}/u.test(literal) || Buffer.byteLength(literal) > 256) {
    throw new Error("--find-support requires one nonblank literal up to 256 bytes without control characters");
  }
  const root = scope.repositoryRoot;
  const tree = await deliveryGit(root, ["--no-lazy-fetch", "ls-tree", "-rz", head]);
  const paths = [];
  for (const entry of gitFields(tree)) {
    if (!entry.startsWith("100")) continue;
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (path.includes(literal) && hasExactGitPathSegments(path)) paths.push({ path });
    if (paths.length > MAX_LOCATIONS) break;
  }
  const matches = await matchingLines(root, head, literal);
  if (!paths.length && !matches.length)
    throw new Error(`No tracked path or text matched ${JSON.stringify(literal)} at ${head}`);
  const locations = [...paths, ...matches].slice(0, MAX_LOCATIONS);
  const truncated = paths.length + matches.length > MAX_LOCATIONS;
  return {
    id: check.id,
    status: "PENDING",
    evaluation: { mode: "agentic", requestId },
    summary: `Pinned locations at ${head} (not evidence)${truncated ? "; more matches, narrow the literal" : ""}`,
    locations,
    truncated,
    evidence: locations.map(({ path, line }) => JSON.stringify(path) + (line ? `:${line}` : "")).join("\n"),
    nextCheck: "Use --supporting-range 'path#Lstart-Lend' on the same request before citing source.",
  };
}
