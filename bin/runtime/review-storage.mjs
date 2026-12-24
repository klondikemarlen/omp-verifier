import { createHash } from "node:crypto";
import { basename, join } from "node:path";

export const MAX_PREDECESSORS = 8;
export const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function hash(value) {
  return createHash("sha256").update(value).digest("hex");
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
