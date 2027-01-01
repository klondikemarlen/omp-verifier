import { SemanticCaptureError } from "#root/omp-plugin/semantic-capture-error.js";
import { classifyPinnedContextPaths, InvalidSupportingRange } from "#root/omp-plugin/semantic-delivery-hunks.js";
import { supportingRangeOptions } from "#root/omp-plugin/semantic-review-pages.js";

export class MissingSemanticRequestState extends Error {
  constructor() {
    super("No semantic request state was found for the supplied check.");
  }
}

export class MisplacedContextRanges extends Error {
  constructor(ranges) {
    super("--context selects changed hunks by path, not by line range. No part of this batch was admitted.");
    this.ranges = ranges;
  }
}

export class SelectedChangedSourceContext extends Error {
  constructor(selectors) {
    const options = selectors.map((selector) => `--context ${JSON.stringify(selector)}`).join(", ");
    super(
      `${options} selects this check's changed source, which is already included in the review. No part of this batch was admitted.`,
    );
  }
}

export class OutsideDeliveryContextPaths extends Error {
  constructor(paths, delivery) {
    super(`Supporting context outside the current delivery: ${[...paths].join(", ")}.`);
    this.paths = paths;
    this.delivery = delivery;
  }
}

export function blocked(id, summary, evidence) {
  return { id, status: "BLOCKED", summary, ...(evidence ? { evidence } : {}) };
}

export class SemanticStateError extends Error {}

export function semanticExecutionError(id, summary, nextCheck, requestId) {
  return {
    id: id || "semantic-evaluation",
    status: "ERROR",
    summary,
    nextCheck,
    ...(requestId ? { evaluation: { mode: "agentic", requestId } } : {}),
  };
}

export function requestBlock(id, error) {
  if (error instanceof SemanticCaptureError) {
    return semanticExecutionError(
      id,
      error.message,
      "Restore evidence capture and retry with the same complete scope and pinned revisions.",
    );
  }

  if (error instanceof SemanticStateError) {
    return semanticExecutionError(
      id,
      error.message,
      "Restore access to the private request state or prepare fresh verification with the same scope.",
    );
  }

  const result = blocked(id || "semantic-evaluation", "Semantic request is unavailable", error.message);
  if (error instanceof MissingSemanticRequestState) {
    result.nextCheck =
      "Retry the exact command from the last review page footer in the owning checkout. If that command still reports missing state, report that prerequisite.";
  } else {
    result.nextCheck =
      "Restore the named request prerequisite, then prepare fresh verification with the original complete scope and actual delivery base. Do not reuse citations from an unavailable or stale request.";
  }
  return result;
}

export async function reviewRequestBlock({ checkId, repositoryRoot, requestId }, error, submittedSupportingRanges) {
  if (error instanceof MisplacedContextRanges) {
    return {
      ...blocked(checkId, "Ordinary context rejected", error.message),
      nextCheck: `Retry the same current request (${requestId}) in the owning checkout. Keep the other arguments and replace the ranged --context options with:\n${supportingRangeOptions(error.ranges)}\nRead the renewed review before assessing.`,
    };
  }

  if (error instanceof SelectedChangedSourceContext) {
    return {
      ...blocked(checkId, "Ordinary context rejected", error.message),
      nextCheck: `Retry the same current request (${requestId}) in the owning checkout. Omit the identified --context options and keep all other arguments, including any --supporting-range options. Read the renewed review before assessing.`,
    };
  }

  if (error instanceof InvalidSupportingRange && submittedSupportingRanges.includes(error.selector)) {
    return {
      ...blocked(checkId, "Supporting range rejected", `${error.message} No part of this batch was admitted.`),
      nextCheck: `Retry the same current request (${requestId}) in the owning checkout. Correct only the identified --supporting-range option and keep the other arguments unchanged. Do not use --remove-context for unadmitted selectors. Read the renewed review before assessing.`,
    };
  }

  if (!(error instanceof OutsideDeliveryContextPaths)) {
    return requestBlock(checkId, error);
  }

  const { unchanged, unavailable } = await classifyPinnedContextPaths(repositoryRoot, error.paths, error.delivery);
  const evidence = ["--context requires another changed hunk. No part of this batch was admitted."];
  const nextCheck = ["Use the same current request in the owning checkout."];
  if (unavailable.length) {
    evidence.push(
      `Not established as unchanged regular files in the pinned comparison: ${unavailable.map((path) => JSON.stringify(path)).join(", ")}.`,
    );
    nextCheck.push(
      "Omit those paths from the retry. If their evidence remains necessary, name the missing prerequisite separately.",
    );
  }
  if (unchanged.length) {
    const selectors = unchanged.map((path) => JSON.stringify(`${path}#Lstart-Lend`));
    nextCheck.push(
      `Locate the material lines at the pinned head, then retry with --supporting-range for the relevant selectors: ${selectors.join(", ")}. Replace start and end with actual line numbers before assessing.`,
    );
  }

  return {
    id: checkId,
    status: "BLOCKED",
    summary: "Ordinary context rejected",
    evidence: evidence.join(" "),
    nextCheck: nextCheck.join(" "),
  };
}
