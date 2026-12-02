import { isUnchangedPinnedFile } from "#root/omp-plugin/semantic-delivery-hunks.js";

export class MissingSemanticRequestState extends Error {
  constructor() {
    super("No semantic request state was found for the supplied check.");
  }
}

export class OutsideDeliveryContextPath extends Error {
  constructor(path, delivery) {
    super(`supporting context path is outside the current delivery: ${path}. Evidence outside the permitted changed hunks requires an explicit manual audit.`);
    this.path = path;
    this.delivery = delivery;
  }
}

export function blocked(id, summary, evidence) {
  return { id, status: "BLOCKED", summary, ...(evidence ? { evidence } : {}) };
}

export function requestBlock(id, error) {
  const result = blocked(id || "semantic-evaluation", "Semantic request is unavailable", error.message);
  if (error instanceof MissingSemanticRequestState) {
    result.nextCheck = "Retry the exact command from the last review page footer in the owning checkout. If that command still reports missing state, report that prerequisite.";
  } else {
    result.nextCheck = "Restore the named request prerequisite, then prepare fresh verification with the original complete scope and actual delivery base. Do not reuse citations from an unavailable or stale request.";
  }
  return result;
}

export async function reviewRequestBlock({ checkId, repositoryRoot }, error, contextPaths) {
  if (!(error instanceof OutsideDeliveryContextPath) || !contextPaths.includes(error.path)
    || !await isUnchangedPinnedFile(repositoryRoot, error.path, error.delivery)) {
    return requestBlock(checkId, error);
  }

  const selector = `${error.path}#Lstart-Lend`;
  return {
    id: checkId,
    status: "BLOCKED",
    summary: "Ordinary context rejected",
    evidence: `--context requires another changed hunk; ${error.path} is unchanged in the pinned comparison.`,
    nextCheck: "Use the same current request in the owning checkout. If you can identify the exact relevant lines of committed text, "
      + `replace --context for this file with review --supporting-range using the selector ${JSON.stringify(selector)}. `
      + "If the lines cannot be located or admitted, report that specific prerequisite.",
  };
}
