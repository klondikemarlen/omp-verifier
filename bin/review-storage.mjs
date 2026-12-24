import { createHash } from "node:crypto";
import { basename, join } from "node:path";

export const MAX_PREDECESSORS = 8;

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
  const match = name.match(/^([A-Za-z0-9_-]+)\.([0-9a-f-]{36})\.json$/);
  if (!match) return null;
  const stateKey = Buffer.from(match[1], "base64url").toString("utf8");
  const identity = stateKey.match(/^([a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*)(?:\0[a-f0-9]{64})?$/);
  if (!identity || requestFileName(stateKey, match[2]) !== name) return null;
  return { checkId: identity[1], stateKey, requestId: match[2] };
}
