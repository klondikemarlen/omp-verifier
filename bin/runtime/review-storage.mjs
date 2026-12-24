import { createHash } from "node:crypto";
import { basename, join } from "node:path";

export const MAX_PREDECESSORS = 8;
export const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function repositoryFileStateKey(checkId, path) {
  return `${checkId}\0${hash(path)}`;
}

export function initialReviewState(stored, contents, reviewHistory, oneShotAssessment) {
  return {
    requestId: stored.payload.requestId,
    requestHash: hash(contents),
    consumed: false,
    ...(reviewHistory ? { reviewHistory } : {}),
    ...(oneShotAssessment ? { oneShotAssessment, requiresReviewDelivery: true } : {}),
    diagnostics: { ...stored.diagnostics, coordinatorMs: 0, operations: 0 },
  };
}

export function decodeReview(contents, state, checkId, requestId, stateKey) {
  if (hash(contents) !== state.requestHash) throw new Error("semantic request file was tampered with");
  let stored;
  try {
    stored = JSON.parse(contents.toString("utf8"));
  } catch {
    throw new Error("semantic request file is not valid JSON");
  }
  if (stored?.payload?.requestId !== requestId || stored?.payload?.check?.id !== checkId) {
    throw new Error("semantic request identity does not match its cache entry");
  }
  if (stateKey !== checkId) {
    const paths = stored.payload.scope.changedPaths;
    if (paths.length !== 1 || stateKey !== repositoryFileStateKey(checkId, paths[0])) {
      throw new Error("semantic request file does not match its repository file scope");
    }
  }
  return stored;
}

export function reviewActivity(state) {
  const last = state.diagnostics?.lastOperationAt ?? state.diagnostics?.createdAt;
  if (
    typeof state.consumed !== "boolean" ||
    !/^[a-f0-9]{64}$/.test(state.requestHash) ||
    !Number.isSafeInteger(last) ||
    last <= 0
  )
    return;
  const predecessors = (state.reviewHistory?.predecessors ?? []).slice(0, MAX_PREDECESSORS);
  const keep = new Set(predecessors.map((item) => item.requestId));
  keep.add(state.diagnostics.previousRequestId);
  return {
    last,
    keep,
    completed: state.consumed,
    assessing: Boolean(state.oneShotAssessment),
    checkpoint: !state.consumed && Boolean(state.batchAssessments || state.batchPagePresentations),
  };
}

export function statePath(cacheDirectory, stateKey) {
  return join(cacheDirectory, "states", `${hash(stateKey)}.json`);
}

export function requestFileName(stateKey, requestId) {
  return `${Buffer.from(stateKey).toString("base64url")}.${requestId}.json`;
}

export function requestIdentity(requestPath) {
  const name = basename(requestPath);
  const match = name.match(/^([A-Za-z0-9_-]+)\.([^.]+)\.json$/);
  if (!match || !REQUEST_ID.test(match[2])) return null;
  const stateKey = Buffer.from(match[1], "base64url").toString("utf8");
  const identity = stateKey.match(/^([a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*)(?:\0[a-f0-9]{64})?$/);
  if (!identity || requestFileName(stateKey, match[2]) !== name) return null;
  return { checkId: identity[1], stateKey, requestId: match[2] };
}
