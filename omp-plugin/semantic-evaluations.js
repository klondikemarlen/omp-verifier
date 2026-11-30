import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

import { loadSemanticContract } from "#root/omp-plugin/semantic-contracts.js";
import { discoverAutomaticVerification } from "#root/omp-plugin/verification-catalog.js";
import { captureDeliveryScope } from "#root/omp-plugin/delivery-scope.js";
import { automaticEvidenceScope, deliveryFindingMode } from "#root/omp-plugin/finding-scope.js";
import { finalAssessmentResult, isSemanticVerdict, normalizeSemanticAssessment, validSemanticText } from "#root/omp-plugin/semantic-assessment.js";
import {
  captureSemanticContext,
  validateContextPathLimit,
  validateSourceByteLimit,
} from "#root/omp-plugin/semantic-context.js";
import { semanticContextMissing } from "#root/omp-plugin/semantic-context-missing.js";
import { captureSemanticContinuation, validateSemanticContinuation } from "#root/omp-plugin/semantic-continuation.js";
import { continuationBatch, continuationReviewPayload } from "#root/omp-plugin/semantic-continuation-review.js";
import { buildSemanticReviewPage, paginateSemanticReview } from "#root/omp-plugin/semantic-review-pages.js";
import { matchPriorAssessment, priorAssessmentResultHash } from "#root/omp-plugin/semantic-prior-assessment.js";
import { saveTimingAssessment } from "#root/omp-plugin/timing-history.js";
import { claimOperationLock, tryClaimRequestLease } from "#root/omp-plugin/file-lease.js";
import { currentVerificationRestart } from "#root/omp-plugin/verification-restart.js";
import { waivedVerificationResult } from "#root/omp-plugin/waived-verification-result.js";
import { blocked, MissingSemanticRequestState, requestBlock } from "#root/omp-plugin/semantic-request-errors.js";

const execFileAsync = promisify(execFile);
const CACHE_DIRECTORY = process.env.OMP_VERIFIER_SEMANTIC_CACHE
  || resolve(tmpdir(), `omp-verifier-semantic-${process.getuid?.() ?? "user"}`);
const GENERATION = process.env.OMP_VERIFIER_GENERATION
  ? JSON.parse(process.env.OMP_VERIFIER_GENERATION) : undefined;
const LOCK_WAIT_MS = 15_000;
const SELECTION_REASONS = new Set([
  "automatic-normal",
  "explicit-check",
  "manual-automatic",
  "default-normal",
  "explicit-quick-tweak",
  "explicit-normal",
  "explicit-rearchitecture",
  "full-delivery",
  "ambiguous-declaration",
  "unknown-declaration",
  "unrecorded",
]);

const MAX_CACHED_REQUESTS = 100;
const MAX_CACHED_CHECKS = 200;
function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function projectCacheDirectory(repositoryRoot) {
  return join(CACHE_DIRECTORY, hash(repositoryRoot));
}

function checkCacheKey(checkId) {
  return hash(checkId);
}

function statePath(cacheDirectory, checkId) {
  return join(cacheDirectory, "states", `${checkCacheKey(checkId)}.json`);
}

function lockPath(cacheDirectory, checkId) {
  return join(cacheDirectory, "locks", `${checkCacheKey(checkId)}.lock`);
}

function requestFileName(checkId, requestId) {
  return `${Buffer.from(checkId).toString("base64url")}.${requestId}.json`;
}

export class InvalidSemanticRequestFilename extends Error {
  constructor() {
    super("Invalid review request filename.");
  }
}

function checkIdFromRequestPath(requestPath) {
  const match = basename(requestPath).match(/^([A-Za-z0-9_-]+)\.([0-9a-f-]{36})\.json$/);
  if (!match) {
    throw new InvalidSemanticRequestFilename();
  }
  const checkId = Buffer.from(match[1], "base64url").toString("utf8");
  if (!/^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/.test(checkId)) {
    throw new InvalidSemanticRequestFilename();
  }
  return { checkId, requestId: match[2] };
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
}

async function atomicWrite(filePath, contents) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

async function withCheckLock(cacheDirectory, checkId, callback) {
  const locksDirectory = join(cacheDirectory, "locks");
  await ensurePrivateDirectory(locksDirectory);
  const filePath = lockPath(cacheDirectory, checkId);
  const release = await claimOperationLock(filePath, LOCK_WAIT_MS, `semantic request state is busy: ${filePath}; finish its owner operation`);

  let completedAssessment;
  try {
    const operationStartedAt = performance.now();
    const operationStartedWall = Date.now();
    const result = await callback();
    const state = await readCurrentState(cacheDirectory, checkId);
    if (state?.diagnostics && state.diagnostics.completedAt === undefined) {
      const now = Date.now();
      const diagnostics = state.diagnostics;
      // A renewal starts a new clock; do not charge its predecessor's work twice.
      const elapsed = performance.now() - operationStartedAt;
      const requestElapsed = Math.max(0, now - Math.max(operationStartedWall, diagnostics.createdAt));
      diagnostics.coordinatorMs += Math.min(elapsed, requestElapsed);
      diagnostics.operations += 1;
      diagnostics.lastOperationAt = now;
      if (state.consumed) diagnostics.completedAt = now;
      await atomicWrite(statePath(cacheDirectory, checkId), JSON.stringify(state));
      if (state.consumed) {
        // Only accepted terminal results close a timing interval. Rejected
        // assessments also return BLOCKED but do not consume the request.
        completedAssessment = {
          requestId: state.requestId,
          status: state.finalResult.status,
          completedAt: now,
        };
      }
    }
    return result;
  } finally {
    await release();
    if (completedAssessment) {
      // History retention must not hold up another operation on the check lock.
      await saveTimingAssessment(completedAssessment).catch(() => {});
    }
  }
}

async function currentRepositoryRoot(cwd) {
  let resolvedCwd = await realpath(cwd);
  try {
    const { stdout } = await execFileAsync("git", ["-C", resolvedCwd, "rev-parse", "--show-toplevel"], {
      maxBuffer: 4_000_000,
    });
    resolvedCwd = await realpath(stdout.trim());
  } catch {
    // Non-git projects use the supplied working directory as their root.
  }
  return resolvedCwd;
}

async function pruneDirectory(directory, maximumEntries) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile()) continue;

    const filePath = join(directory, entry.name);
    try {
      files.push({ path: filePath, modifiedAt: (await stat(filePath)).mtimeMs });
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  if (files.length <= maximumEntries) return;

  files.sort((left, right) => right.modifiedAt - left.modifiedAt);
  await Promise.all(files.slice(maximumEntries).map(file => rm(file.path, { force: true })));
}

async function requestCacheRoot(repositoryRoot) {
  const cacheDirectory = projectCacheDirectory(repositoryRoot);
  await ensurePrivateDirectory(cacheDirectory);
  const requestsDirectory = join(cacheDirectory, "requests");
  const statesDirectory = join(cacheDirectory, "states");
  await ensurePrivateDirectory(requestsDirectory);
  await ensurePrivateDirectory(statesDirectory);
  // Generation collection needs every pending state, including quiet projects.
  // Legacy caches retain their existing bounded retention policy.
  if (!GENERATION) {
    await pruneDirectory(requestsDirectory, MAX_CACHED_REQUESTS);
    await pruneDirectory(statesDirectory, MAX_CACHED_CHECKS);
  }
  return cacheDirectory;
}

async function readCurrentState(cacheDirectory, checkId) {
  try {
    return JSON.parse(await readFile(statePath(cacheDirectory, checkId), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw new Error(`could not read semantic request state: ${error.message}`, { cause: error });
  }
}

async function readRequiredCurrentState(cacheDirectory, checkId) {
  const state = await readCurrentState(cacheDirectory, checkId);
  if (!state) {
    throw new MissingSemanticRequestState();
  }

  return state;
}

async function readStoredRequest(cacheDirectory, checkId, requestId, { requireCurrent = true } = {}) {
  const currentState = await readRequiredCurrentState(cacheDirectory, checkId);
  if (requireCurrent && currentState.requestId !== requestId) {
    throw new Error("semantic request has been superseded");
  }
  if (requireCurrent && currentState.consumed) throw new Error("semantic request has already been consumed");

  const requestPath = join(cacheDirectory, "requests", requestFileName(checkId, requestId));
  let contents;
  try {
    contents = await readFile(requestPath);
  } catch (error) {
    throw new Error(`semantic request file is unavailable: ${error.message}`, { cause: error });
  }
  if (hash(contents) !== currentState.requestHash) throw new Error("semantic request file was tampered with");

  let stored;
  try {
    stored = JSON.parse(contents.toString("utf8"));
  } catch {
    throw new Error("semantic request file is not valid JSON");
  }
  if (stored?.payload?.requestId !== requestId || stored?.payload?.check?.id !== checkId) {
    throw new Error("semantic request identity does not match its cache entry");
  }
  return { requestPath, currentState, stored };
}

async function previousRequest(cacheDirectory, checkId) {
  try {
    const currentState = await readCurrentState(cacheDirectory, checkId);
    if (!currentState?.requestId) return undefined;
    return await readStoredRequest(cacheDirectory, checkId, currentState.requestId, { requireCurrent: false });
  } catch {
    return undefined;
  }
}

async function currentDefinition(check) {
  let manifestContents;
  try {
    manifestContents = await readFile(check.manifestPath, "utf8");
  } catch (error) {
    throw new Error(`plugin manifest is unavailable: ${error.message}`, { cause: error });
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestContents);
  } catch (error) {
    throw new Error(`plugin manifest is not valid JSON: ${error.message}`, { cause: error });
  }
  const entries = manifest?.omp?.verifications;
  const entry = Array.isArray(entries) ? entries.find(candidate => candidate?.id === check.id) : undefined;
  if (!entry || entry.mode !== "agentic") throw new Error("plugin manifest no longer declares this agentic check");

  const packageName = typeof manifest.name === "string" && manifest.name ? manifest.name : check.packageName;
  const contract = await loadSemanticContract({
    checkId: check.id,
    packageName,
    packageVersion: typeof manifest.version === "string" ? manifest.version : undefined,
    packagePath: check.packagePath,
    contractReference: entry.contract,
  });
  return {
    label: validSemanticText(entry.label, "label"),
    description: validSemanticText(entry.description, "description"),
    manifestHash: hash(manifestContents),
    contract,
  };
}


function previousSourceContext(payload) {
  if (!payload?.continuation) return payload?.context;
  return {
    ...payload.context,
    changedCode: payload.continuation.batches.flatMap(batch => batch.context.changedCode),
    changedCodeCoverage: payload.continuation.batches.flatMap(batch => batch.context.changedCodeCoverage ?? []),
  };
}

async function captureRequest({
  check,
  repositoryRoot,
  changedPaths,
  contextPaths,
  callerContextPaths = [],
  externalContextPaths = [],
  surroundingPaths = [],
  previousContext,
  maxSourceBytes,
  maxContextPaths,
  sourceRecovery,
  automaticScope,
  continuation = false,
  selectionReason,
  renewalReason = "initial",
  previousRequestId,
}) {
  const createdAt = Date.now();
  const captureStartedAt = performance.now();
  const sourceByteLimit = validateSourceByteLimit(maxSourceBytes);
  const definition = await currentDefinition(check);
  const captured = await captureSemanticContext({
    repositoryRoot,
    changedPaths,
    contextPaths,
    callerContextPaths,
    externalContextPaths,
    surroundingPaths,
    previousContext,
    maxSourceBytes: sourceByteLimit,
    maxContextPaths,
    sourceRecovery,
    delivery: automaticScope?.delivery,
  });
  const missingContext = semanticContextMissing(definition.contract.requiredContext, captured);
  const requestId = randomUUID();
  const payload = {
    version: 1,
    requestId,
    ...(GENERATION ? { generation: GENERATION } : {}),
    nonce: randomUUID(),
    check: {
      id: check.id,
      label: definition.label,
      description: definition.description,
    },
    standard: {
      id: definition.contract.standardId,
      source: definition.contract.source,
      sourceDetails: definition.contract.sourceDetails,
      gold: definition.contract.gold,
      requiredContext: definition.contract.requiredContext,
      rubric: definition.contract.rubric,
    },
    scope: {
      repositoryRoot,
      changedPaths: captured.context.changedPaths,
      findingMode: deliveryFindingMode(automaticScope?.delivery, captured.context.changedPaths),
      contextPaths: [...contextPaths],
      callerContextPaths: [...callerContextPaths],
      ...(externalContextPaths.length ? { externalContextPaths: [...externalContextPaths] } : {}),
      ...(surroundingPaths.length ? { surroundingPaths: [...surroundingPaths] } : {}),
      maxSourceBytes: sourceByteLimit,
      ...(maxContextPaths === undefined ? {} : {
        maxContextPaths,
      }),
      ...(sourceRecovery ? { sourceRecovery: { ...sourceRecovery } } : {}),
      ...(automaticScope ? { automatic: automaticScope } : {}),
    },
    context: captured.context,
    missingContext,
  };
  if (continuation) {
    payload.continuation = await captureSemanticContinuation({
      repositoryRoot,
      changedPaths: payload.scope.changedPaths,
      contextPaths,
      callerContextPaths,
      externalContextPaths,
      surroundingPaths,
      externalSnapshot: captured.context.externalContext,
      previousContext,
      maxSourceBytes: sourceByteLimit,
      maxContextPaths,
      sourceRecovery,
      automaticScope,
    }, definition.contract.requiredContext);
  }
  const stored = {
    payload,
    diagnostics: {
      createdAt,
      captureMs: performance.now() - captureStartedAt,
      selectionReason: selectionReason === undefined ? (automaticScope ? "automatic-normal" : "explicit-check")
        : SELECTION_REASONS.has(selectionReason) ? selectionReason : "unrecorded",
      renewalReason,
      previousRequestId,
    },
    runtime: {
      manifestPath: check.manifestPath,
      packagePath: check.packagePath,
      manifestHash: definition.manifestHash,
      contractHash: definition.contract.contractHash,
      sourceHash: definition.contract.sourceHash,
      contextFingerprint: captured.fingerprint,
    },
  };
  return { requestId, payload, stored };
}

function requestEnvelope(payload, requestPath, state = {}, batchIndex) {
  payload = continuationReviewPayload(payload, state, batchIndex);
  let summary = "Semantic evaluation is ready for assessment";
  if (payload.missingContext.length) {
    summary = "Semantic evaluation awaits required context";
  }
  if (payload.continuation) {
    summary = payload.continuation.phase === "batch"
      ? "Semantic continuation awaits a batch checkpoint; the whole review remains pending"
      : "Semantic continuation awaits the final whole-scope assessment";
  }

  return {
    id: payload.check.id,
    status: "PENDING",
    summary,
    ...(payload.missingContext.length ? { evidence: payload.missingContext.join("; ") } : {}),
    reviewRequest: { ...payload, path: requestPath },
  };
}

async function persistRequest(cacheDirectory, checkId, requestPath, stored, previousResult) {
  const requestContents = JSON.stringify(stored);
  await atomicWrite(requestPath, requestContents);
  const state = {
    requestId: stored.payload.requestId,
    requestHash: hash(requestContents),
    consumed: false,
    diagnostics: {
      ...stored.diagnostics,
      coordinatorMs: 0,
      operations: 0,
    },
  };
  if (previousResult) {
    const historyDirectory = join(cacheDirectory, "history");
    await ensurePrivateDirectory(historyDirectory);
    if (!GENERATION) {
      await pruneDirectory(historyDirectory, MAX_CACHED_REQUESTS);
    }
    const previousRequestId = previousResult.evaluation.requestId;
    const historyPath = join(historyDirectory, requestFileName(checkId, previousRequestId));
    await atomicWrite(historyPath, JSON.stringify({
      result: previousResult,
      supersededBy: state.requestId,
    }));
  }
  await atomicWrite(statePath(cacheDirectory, checkId), JSON.stringify(state));
}

function retainedFinalResult(result, checkId, requestId) {
  if (result?.id !== checkId || result.evaluation?.requestId !== requestId || !isSemanticVerdict(result.status)) {
    throw new Error("completed semantic request has no retained final result; prepare fresh verification");
  }

  return result;
}

async function historicalReview(target) {
  const historyPath = join(target.cacheDirectory, "history", requestFileName(target.checkId, target.requestId));
  let contents;
  try {
    contents = await readFile(historyPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const { result, supersededBy } = JSON.parse(contents);
  return {
    id: target.checkId,
    status: "SUPERSEDED",
    summary: "Historical assessment only; this BLOCKED review was superseded by surrounding evidence",
    historicalResult: retainedFinalResult(result, target.checkId, target.requestId),
    evaluation: { mode: "agentic", requestId: target.requestId, supersededBy },
  };
}

async function loadRequestForOperation({ cwd, requestPath }) {
  const repositoryRoot = await currentRepositoryRoot(cwd);
  const cacheDirectory = projectCacheDirectory(repositoryRoot);
  const requestsDirectory = join(cacheDirectory, "requests");
  const absoluteRequestPath = resolve(cwd, requestPath);
  if (dirname(absoluteRequestPath) !== requestsDirectory) {
    throw new Error("request file is outside this project's private semantic request cache");
  }
  const { checkId, requestId } = checkIdFromRequestPath(absoluteRequestPath);
  return { repositoryRoot, cacheDirectory, absoluteRequestPath, checkId, requestId };
}

export async function readCheckpointHandoffTarget({ cwd, requestPath }) {
  const target = await loadRequestForOperation({
    cwd,
    requestPath,
  });
  const { stored, currentState } = await readStoredRequest(target.cacheDirectory, target.checkId, target.requestId);
  if (!stored.payload.continuation || !Object.keys(currentState.batchAssessments ?? {}).length) {
    throw new Error("A fresh reviewer handoff requires an accepted batch checkpoint on the current continuation");
  }

  return {
    requestId: target.requestId,
    requestPath: target.absoluteRequestPath,
    repositoryRoot: target.repositoryRoot,
    delivery: stored.payload.scope.automatic?.delivery,
  };
}

async function validateFreshness({ checkId, repositoryRoot, stored }) {
  const { payload, runtime } = stored;
  const delivery = payload.scope.automatic?.delivery;
  if (payload.scope.findingMode !== deliveryFindingMode(delivery, payload.scope.changedPaths)) {
    throw new Error("request predates current finding attribution; prepare fresh verification with the complete current scope");
  }
  // Older stored requests have no source cap and retain their original fingerprint shape.
  const usesLegacySourceLimit = payload.scope.maxSourceBytes === undefined;
  const sourceByteLimit = validateSourceByteLimit(payload.scope.maxSourceBytes);
  if (payload.scope.repositoryRoot !== repositoryRoot) throw new Error("request project root no longer matches the active project");
  const check = {
    id: checkId,
    packageName: payload.standard.sourceDetails.package,
    packagePath: runtime.packagePath,
    manifestPath: runtime.manifestPath,
  };
  const definition = await currentDefinition(check);
  if (definition.manifestHash !== runtime.manifestHash
    || definition.contract.contractHash !== runtime.contractHash
    || definition.contract.sourceHash !== runtime.sourceHash) {
    throw new Error("supplied standard or provider manifest changed after the request was prepared");
  }

  const captured = await captureSemanticContext({
    repositoryRoot,
    changedPaths: payload.scope.changedPaths,
    contextPaths: payload.scope.contextPaths,
    callerContextPaths: payload.scope.callerContextPaths,
    externalContextPaths: payload.scope.externalContextPaths,
    surroundingPaths: payload.scope.surroundingPaths,
    externalSnapshot: payload.context.externalContext,
    previousContext: previousSourceContext(payload),
    maxSourceBytes: sourceByteLimit,
    maxContextPaths: payload.scope.maxContextPaths,
    sourceRecovery: payload.scope.sourceRecovery,
    legacyRequest: usesLegacySourceLimit,
    delivery,
  });
  if (captured.fingerprint !== runtime.contextFingerprint || captured.fingerprint !== payload.context.fingerprint) {
    throw new Error("captured source or project context changed after the request was prepared");
  }
  if (payload.priorAssessment && JSON.stringify(captured.context) !== JSON.stringify(payload.context)) {
    throw new Error("captured inputs for the prior assessment changed; prepare fresh verification");
  }
  if (usesLegacySourceLimit) {
    payload.scope.maxSourceBytes = sourceByteLimit;
    payload.context.evidenceBudget.maxSourceBytes = sourceByteLimit;
  }
  if (payload.continuation) await validateSemanticContinuation(payload);
}

function samePinnedDelivery(previous, next) {
  return previous?.reviewScope !== undefined && previous.reviewScope === next?.reviewScope
    && previous.baseRef === next.baseRef && previous.baseCommit === next.baseCommit
    && previous.mergeBaseCommit === next.mergeBaseCommit && previous.comparisonCommit === next.comparisonCommit
    && previous.headCommit === next.headCommit;
}

async function reconcileAutomaticScope(target, current, { explicitSurrounding }) {
  const { payload, runtime } = current.stored;
  const automatic = payload.scope.automatic;
  if (!automatic) return undefined;
  if (payload.scope.repositoryRoot !== target.repositoryRoot) {
    throw new Error("request project root no longer matches the active project");
  }

  const delivery = await captureDeliveryScope({
    repositoryRoot: target.repositoryRoot,
    baseRef: automatic.delivery.baseRef,
    candidatePaths: automatic.delivery.candidatePaths,
    wholeFilePaths: automatic.delivery.wholeFilePaths,
    reviewScope: automatic.delivery.reviewScope,
  });
  let viewedPaths;
  if (delivery.reviewScope === "commit" && automatic.viewedPaths
    && delivery.baseCommit === automatic.delivery.baseCommit && delivery.headCommit === automatic.delivery.headCommit) {
    // The request stores only paths it actually skipped, on the captured revisions.
    viewedPaths = new Set(automatic.viewedPaths);
  }
  const plan = await discoverAutomaticVerification({
    repositoryRoot: target.repositoryRoot,
    changedPaths: delivery.changedPaths,
    packageDirectory: automatic.packageDirectory,
    workLevel: automatic.workLevel,
    isDelivery: true,
    reviewScope: delivery.reviewScope,
    viewedPaths,
  });
  const selection = plan.selections.find(({ check }) => check.id === target.checkId);
  const blockers = [...plan.results, ...(selection?.skippedResults ?? [])].filter(result => result.status === "BLOCKED");
  if (blockers.length) {
    throw new Error(blockers.map(result => `${result.id}: ${result.summary}${result.evidence ? `: ${result.evidence}` : ""}`).join("; "));
  }
  if (!selection?.matches.length) {
    return {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: "The automatic check no longer applies to the current delivery scope",
      evaluation: { mode: "agentic", requestId: target.requestId },
    };
  }
  if (selection.check.mode !== "agentic") {
    throw new Error("the current provider now declares a deterministic check; rerun automatic verification against the delivery base");
  }

  const changedPaths = [...new Set(selection.matches.map(match => match.path))].sort();
  const sameScope = JSON.stringify(delivery) === JSON.stringify(automatic.delivery)
    && JSON.stringify(changedPaths) === JSON.stringify(payload.scope.changedPaths)
    && selection.check.manifestPath === runtime.manifestPath;
  if (sameScope) {
    try {
      await validateFreshness({ checkId: target.checkId, repositoryRoot: target.repositoryRoot, stored: current.stored });
      return undefined;
    } catch (error) {
      if (explicitSurrounding) {
        throw error;
      }
      // Integrity was checked before this call. Changed evidence needs a new
      // request, never the old assessment or its page-completion receipts.
    }
  }
  if (explicitSurrounding) {
    throw new Error("surrounding lines require the current request's original delivery scope and pinned revisions");
  }

  // Older automatic captures may have enrolled source without user authorization.
  const retainedScope = payload.context.sourceInventory.scope === "delivery" ? payload.scope : undefined;
  const captured = await captureRequest({
    check: selection.check,
    repositoryRoot: target.repositoryRoot,
    changedPaths,
    contextPaths: retainedScope?.contextPaths ?? [],
    callerContextPaths: retainedScope?.callerContextPaths,
    externalContextPaths: retainedScope?.externalContextPaths,
    surroundingPaths: samePinnedDelivery(automatic.delivery, delivery)
      && isDeepStrictEqual(changedPaths, payload.scope.changedPaths) ? retainedScope?.surroundingPaths : undefined,
    previousContext: previousSourceContext(payload),
    maxSourceBytes: payload.scope.maxSourceBytes,
    maxContextPaths: payload.scope.maxContextPaths,
    sourceRecovery: payload.scope.sourceRecovery,
    continuation: Boolean(payload.continuation),
    automaticScope: {
      packageDirectory: plan.packageDirectory,
      delivery,
      ...(automatic.workLevel ? { workLevel: automatic.workLevel } : {}),
      ...(selection.viewedPaths ? { viewedPaths: selection.viewedPaths } : {}),
    },
    selectionReason: current.stored.diagnostics?.selectionReason,
    renewalReason: sameScope ? "evidence-or-provider-changed" : "delivery-scope-changed",
    previousRequestId: payload.requestId,
  });
  const requestPath = join(target.cacheDirectory, "requests", requestFileName(target.checkId, captured.requestId));
  await persistRequest(target.cacheDirectory, target.checkId, requestPath, captured.stored);
  return {
    ...requestEnvelope(captured.payload, requestPath),
    evaluation: { mode: "agentic", requestId: target.requestId, supersededBy: captured.requestId },
  };
}

async function reconcileRequest(target, { explicitSurrounding = false, showHistorical = false } = {}) {
  const currentState = await readCurrentState(target.cacheDirectory, target.checkId);
  const isCurrent = currentState?.requestId === target.requestId;
  if (!isCurrent && showHistorical) {
    const result = await historicalReview(target);
    if (result) {
      return { result };
    }
  }
  if (!currentState) {
    throw new MissingSemanticRequestState();
  }
  if (!isCurrent && explicitSurrounding) {
    return { result: {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: "Surrounding lines cannot renew an obsolete request; review the current request first",
      evaluation: { mode: "agentic", requestId: target.requestId },
    } };
  }

  const current = await readStoredRequest(target.cacheDirectory, target.checkId, currentState.requestId, {
    requireCurrent: false,
  });
  if (explicitSurrounding && current.stored.payload.scope.automatic?.delivery?.reviewScope === undefined) {
    throw new Error("surrounding lines require a commit or final hunk review");
  }
  if (!isCurrent && !(await replacementCoversReviewScope(target, current.stored.payload.scope.automatic))) {
    return { result: {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: "Obsolete semantic operation skipped; the current request has a different review scope",
      evaluation: { mode: "agentic", requestId: target.requestId },
    } };
  }
  const automaticResult = await reconcileAutomaticScope(target, current, { explicitSurrounding });
  if (automaticResult) return { result: automaticResult };
  if (!current.stored.payload.scope.automatic) {
    await validateFreshness({
      checkId: target.checkId,
      repositoryRoot: target.repositoryRoot,
      stored: current.stored,
    });
  }
  if (isCurrent) {
    const finalResult = currentState.consumed
      ? retainedFinalResult(currentState.finalResult, target.checkId, target.requestId)
      : undefined;
    if (!finalResult || (explicitSurrounding && finalResult.status === "BLOCKED")) {
      return { ...current, finalResult };
    }

    return { result: finalResult };
  }

  const evaluation = {
    mode: "agentic",
    requestId: target.requestId,
    supersededBy: currentState.requestId,
  };
  if (currentState.consumed) {
    return { result: {
      id: target.checkId,
      status: "SUPERSEDED",
      summary: "Obsolete semantic operation skipped; the current request has already been assessed",
      evaluation,
    } };
  }

  return { result: {
    ...requestEnvelope(current.stored.payload, current.requestPath, currentState),
    evaluation,
  } };
}

async function replacementCoversReviewScope(target, currentAutomatic) {
  // A stale file is not evidence. Read it only to prevent redirecting the old handle to a different or narrower scope.
  try {
    const { payload } = JSON.parse(await readFile(target.absoluteRequestPath, "utf8"));
    if (payload?.requestId !== target.requestId || payload?.check?.id !== target.checkId) {
      return false;
    }

    const previousAutomatic = payload.scope.automatic;
    const previousDelivery = previousAutomatic?.delivery;
    const currentDelivery = currentAutomatic?.delivery;
    if (previousDelivery?.reviewScope !== currentDelivery?.reviewScope) {
      return false;
    }
    if (!currentAutomatic?.viewedPaths) {
      return true;
    }
    if (previousDelivery?.baseCommit !== currentDelivery.baseCommit || previousDelivery?.headCommit !== currentDelivery.headCommit) {
      return false;
    }

    const previouslySkipped = new Set(previousAutomatic.viewedPaths);
    return currentAutomatic.viewedPaths.every(path => previouslySkipped.has(path));
  } catch {
    return false;
  }
}

async function reusableResult({ cacheDirectory, check, repositoryRoot, changedPaths, contextPaths, maxSourceBytes, sourceRecovery, automaticScope, restartId, reuseExisting }) {
  try {
    const state = await readCurrentState(cacheDirectory, check.id);
    if (!state?.requestId) return undefined;
    if (!reuseExisting && state.requestId !== restartId) {
      return undefined;
    }

    const { stored, requestPath } = await readStoredRequest(cacheDirectory, check.id, state.requestId, {
      requireCurrent: false,
    });
    const { payload, runtime } = stored;
    const result = state.finalResult;
    if (state.consumed && (result?.id !== check.id || result.evaluation?.mode !== "agentic"
      || result.evaluation.requestId !== state.requestId || !isSemanticVerdict(result.status))) return undefined;

    const selectedPaths = [...new Set(changedPaths)].sort();
    if (payload.scope.repositoryRoot !== repositoryRoot
      || runtime.manifestPath !== check.manifestPath || runtime.packagePath !== check.packagePath
      || !isDeepStrictEqual(payload.scope.changedPaths, selectedPaths)
      || !contextPaths.every(selector => payload.scope.contextPaths.includes(selector))
      || payload.scope.maxSourceBytes !== maxSourceBytes
      || !isDeepStrictEqual(payload.scope.sourceRecovery, sourceRecovery)
      || !isDeepStrictEqual(payload.scope.automatic?.viewedPaths, automaticScope?.viewedPaths)
      || !isDeepStrictEqual(payload.scope.automatic?.priorEvidenceTarget, automaticScope?.priorEvidenceTarget)
      || !isDeepStrictEqual(automaticEvidenceScope(payload.scope.automatic, selectedPaths), automaticEvidenceScope(automaticScope, selectedPaths))) {
      return undefined;
    }

    // Validate the whole capture, including selectors enrolled during review.
    // A narrower automatic invocation must not silently discard material evidence.
    await validateFreshness({ checkId: check.id, repositoryRoot, stored });
    if (state.consumed) {
      return result;
    }

    const pending = requestEnvelope(payload, requestPath, state);
    if (restartId === state.requestId) {
      const view = paginateSemanticReview(pending);
      const { nextPage } = reviewPageProgress(view, state);
      pending.reviewProgress = {
        nextPage: nextPage ?? (view.count - 1),
      };
    }
    return pending;
  } catch {
    // Missing, damaged, or stale prior proof is not an execution failure.
    // Normal capture below must establish a fresh request instead.
    return undefined;
  }
}

export async function prepareSemanticEvaluation({
  check,
  cwd,
  changedPaths = [],
  repositoryRoot = cwd,
  contextPaths = [],
  maxSourceBytes,
  sourceRecovery,
  automaticScope,
  reuseExisting = false,
  selectionReason,
}) {
  if (!check || check.mode !== "agentic" || !check.manifestPath || !check.packagePath) {
    return blocked(check?.id || "semantic-evaluation", "Semantic verification check is not supported by this runtime");
  }

  try {
    const sourceByteLimit = validateSourceByteLimit(maxSourceBytes);
    const root = await realpath(repositoryRoot);
    const cacheDirectory = await requestCacheRoot(root);
    return await withCheckLock(cacheDirectory, check.id, async () => {
      const restart = currentVerificationRestart();
      const key = `semantic:${check.id}`;
      const restartId = await restart?.read(key);
      if (reuseExisting || typeof restartId === "string") {
        const accepted = await reusableResult({
          cacheDirectory, check, repositoryRoot: root, changedPaths, contextPaths,
          maxSourceBytes: sourceByteLimit, sourceRecovery, automaticScope,
          restartId,
          reuseExisting,
        });
        if (accepted) {
          if (accepted.reviewRequest) {
            await restart?.save(key, accepted.reviewRequest.requestId);
          }
          return accepted;
        }
      }
      const previousCapture = await previousRequest(cacheDirectory, check.id);
      const previous = previousCapture?.stored;
      const previousDelivery = previous?.payload.scope.automatic?.delivery;
      const delivery = automaticScope?.delivery;
      const isSameReview = previous?.payload.scope.repositoryRoot === root
        && previous.runtime.manifestPath === check.manifestPath && previous.runtime.packagePath === check.packagePath
        && Boolean(previousDelivery) === Boolean(delivery)
        && previousDelivery?.baseRef === delivery?.baseRef
        && previousDelivery?.reviewScope === delivery?.reviewScope;
      const isSameEvidenceScope = isSameReview
        && previousDelivery?.mergeBaseCommit === delivery?.mergeBaseCommit
        && previousDelivery?.comparisonCommit === delivery?.comparisonCommit
        && isDeepStrictEqual(previous.payload.scope.changedPaths, [...new Set(changedPaths)].sort());
      // Repeat automatic committed reviews retain requested support across
      // revisions, but must revalidate its membership and recapture its hunks.
      const hasRetainedSupportingHunks = isSameReview && delivery?.reviewScope !== undefined
        && previous.payload.context.targetedContext?.some(record => record.source === "supporting-hunk" && !record.selector);
      const retainSelectors = reuseExisting && (isSameEvidenceScope || hasRetainedSupportingHunks)
        && (!automaticScope || previous.payload.context.sourceInventory.scope === "delivery");
      const retainedScope = retainSelectors ? previous.payload.scope : undefined;
      const result = await captureRequest({
        check,
        repositoryRoot: root,
        changedPaths,
        contextPaths: [...new Set([...(retainedScope?.contextPaths ?? []), ...contextPaths])],
        callerContextPaths: retainedScope?.callerContextPaths,
        externalContextPaths: retainedScope?.externalContextPaths,
        surroundingPaths: samePinnedDelivery(previousDelivery, delivery)
          && isSameEvidenceScope ? retainedScope?.surroundingPaths : undefined,
        previousContext: previousSourceContext(previous?.payload),
        maxSourceBytes: sourceByteLimit,
        maxContextPaths: retainedScope?.maxContextPaths,
        sourceRecovery,
        automaticScope,
        continuation: (isSameEvidenceScope || retainSelectors) && Boolean(previous?.payload.continuation),
        selectionReason,
        renewalReason: previous ? (reuseExisting ? "evidence-scope-provider-or-policy-changed" : "fresh-preparation") : "initial",
        previousRequestId: previous?.payload.requestId,
      });
      if (automaticScope?.priorEvidenceTarget && previousCapture) {
        const priorAssessment = await matchPriorAssessment(previousCapture, result.stored);
        if (priorAssessment) {
          result.payload.priorAssessment = priorAssessment;
        }
      }
      const requestPath = join(cacheDirectory, "requests", requestFileName(check.id, result.requestId));
      await persistRequest(cacheDirectory, check.id, requestPath, result.stored);
      await restart?.save(key, result.requestId);
      return requestEnvelope(result.payload, requestPath);
    });
  } catch (error) {
    return requestBlock(check.id, error);
  }
}

function* surroundingRecords(payload) {
  const contexts = payload.continuation?.batches.map(batch => batch.context) ?? [payload.context];
  for (const context of contexts) {
    for (const record of context.targetedContext) {
      if (record.source === "supporting-hunk" && record.selector) {
        yield record;
      }
    }
  }
}

function* surroundingLineKeys(record) {
  if (typeof record.content !== "string") return;

  const lines = record.content.split("\n");
  for (const [offset, text] of lines.entries()) {
    const line = record.startLine + offset;
    if (line <= record.endLine && text.trim()) {
      yield JSON.stringify([record.path, record.state, record.reference, line]);
    }
  }
}

function requireNewSurroundingEvidence(previous, next, newSelectors) {
  const previousLines = new Set();
  for (const record of surroundingRecords(previous)) {
    for (const line of surroundingLineKeys(record)) {
      previousLines.add(line);
    }
  }

  const unavailable = new Set();
  for (const record of surroundingRecords(next)) {
    if (!newSelectors.has(record.selector)) {
      continue;
    }

    for (const line of surroundingLineKeys(record)) {
      if (!previousLines.has(line)) return;
    }
    if (record.reason) {
      unavailable.add(`${record.selector}: ${record.reason}`);
    }
  }

  const details = unavailable.size ? ` ${[...unavailable].join("; ")}` : "";
  throw new Error(`No new surrounding source lines were admitted; the previous request was retained.${details}`);
}

export async function readSemanticEvaluation({
  cwd, requestPath, contextPaths = [], callerContextPaths = [], externalContextPaths = [], surroundingPaths = [],
  removeContextPaths = [], continuation = false, batchIndex, maxContextPaths, resume = false,
  waiver,
}) {
  let target;
  try {
    target = await loadRequestForOperation({ cwd, requestPath });
  } catch (error) {
    if (error instanceof InvalidSemanticRequestFilename) {
      throw error;
    }

    return requestBlock(undefined, error);
  }

  if (target.checkId === waiver?.id) {
    return waivedVerificationResult(waiver);
  }

  try {
    return await withCheckLock(target.cacheDirectory, target.checkId, async () => {
      if (typeof resume !== "boolean") {
        throw new Error("resume must be a boolean");
      }
      if (!Array.isArray(surroundingPaths)) {
        throw new Error("surroundingPaths must be an array of exact side:path#line selectors");
      }
      const hasContextOptions = [contextPaths, callerContextPaths, externalContextPaths, surroundingPaths, removeContextPaths]
        .some(paths => !Array.isArray(paths) || paths.length > 0);
      const explicitSurrounding = surroundingPaths.length > 0;
      const hasReviewOptions = continuation || batchIndex !== undefined || maxContextPaths !== undefined || hasContextOptions;
      if (resume && hasReviewOptions) {
        throw new Error("resume cannot be combined with continuation renewal, batch selection, or context options");
      }

      const { result: reconciled, stored, currentState, finalResult } = await reconcileRequest(target, {
        explicitSurrounding,
        showHistorical: !resume && !hasReviewOptions,
      });
      if (reconciled) {
        if (resume && reconciled.reviewRequest) {
          return {
            ...reconciled,
            reviewPage: buildSemanticReviewPage(reconciled),
          };
        }

        return reconciled;
      }
      if (resume) {
        const result = requestEnvelope(stored.payload, target.absoluteRequestPath, currentState);
        const view = paginateSemanticReview(result);
        const { nextPage } = reviewPageProgress(view, currentState);
        const pageIndex = nextPage ?? (view.count - 1);
        return {
          ...result,
          reviewPage: view.page(pageIndex),
        };
      }

      if (!Array.isArray(contextPaths)) throw new Error("contextPaths must be an array of project-relative paths");
      if (!Array.isArray(callerContextPaths)) throw new Error("callerContextPaths must be an array of project-relative paths");
      if (!Array.isArray(externalContextPaths)) throw new Error("externalContextPaths must be an array of pinned external selectors");
      if (!Array.isArray(removeContextPaths)) throw new Error("removeContextPaths must be an array of retained selectors");
      if (finalResult && (contextPaths.length || callerContextPaths.length || externalContextPaths.length
        || removeContextPaths.length || maxContextPaths !== undefined || batchIndex !== undefined)) {
        throw new Error("renewing a completed BLOCKED request must preserve its context, budgets, and complete review scope");
      }

      const previousContextPaths = stored.payload.scope.contextPaths;
      const previousCallerContext = stored.payload.scope.callerContextPaths ?? [];
      const previousExternalContext = stored.payload.scope.externalContextPaths ?? [];
      const previousSurroundingPaths = stored.payload.scope.surroundingPaths ?? [];
      const retainedSelectors = new Set([
        ...previousContextPaths, ...previousCallerContext, ...previousExternalContext, ...previousSurroundingPaths,
      ]);
      const removedSelectors = new Set(removeContextPaths);
      for (const selector of removedSelectors) {
        if (!retainedSelectors.has(selector)) throw new Error(`context selector is not retained: ${selector}`);
      }
      const additionalContextPaths = [...new Set([
        ...previousContextPaths.filter(selector => !removedSelectors.has(selector)),
        ...contextPaths,
      ])];
      const additionalCallerContext = [...new Set([
        ...previousCallerContext.filter(selector => !removedSelectors.has(selector)),
        ...callerContextPaths,
      ])];
      const additionalExternalContext = [...new Set([
        ...previousExternalContext.filter(selector => !removedSelectors.has(selector)),
        ...externalContextPaths,
      ])];
      const additionalSurroundingPaths = [...new Set([
        ...previousSurroundingPaths.filter(selector => !removedSelectors.has(selector)),
        ...surroundingPaths,
      ])];
      const newSurroundingSelectors = new Set(surroundingPaths.filter(selector => !previousSurroundingPaths.includes(selector)));
      const requestedContextPathLimit = maxContextPaths === undefined ? stored.payload.scope.maxContextPaths : maxContextPaths;
      const contextPathLimit = validateContextPathLimit(requestedContextPathLimit);
      const hasLimitChange = maxContextPaths !== undefined && maxContextPaths !== stored.payload.scope.maxContextPaths;
      const hasContextChanges = removedSelectors.size > 0
        || additionalContextPaths.length !== previousContextPaths.length
        || additionalCallerContext.length !== previousCallerContext.length
        || additionalExternalContext.length !== previousExternalContext.length
        || newSurroundingSelectors.size > 0;
      if (typeof continuation !== "boolean") throw new Error("continuation must be a boolean");
      if (batchIndex !== undefined && (continuation || hasContextChanges || hasLimitChange)) {
        throw new Error("batch selection cannot be combined with continuation renewal, context changes, or selector-limit changes");
      }
      if (finalResult && !newSurroundingSelectors.size) {
        return finalResult;
      }
      if (!hasContextChanges && !continuation && !hasLimitChange) {
        return requestEnvelope(stored.payload, target.absoluteRequestPath, currentState, batchIndex);
      }

      const check = {
        id: target.checkId,
        mode: "agentic",
        manifestPath: stored.runtime.manifestPath,
        packagePath: stored.runtime.packagePath,
        packageName: stored.payload.standard.sourceDetails.package,
      };
      const result = await captureRequest({
        check,
        repositoryRoot: target.repositoryRoot,
        changedPaths: stored.payload.scope.changedPaths,
        contextPaths: additionalContextPaths,
        callerContextPaths: additionalCallerContext,
        externalContextPaths: additionalExternalContext,
        surroundingPaths: additionalSurroundingPaths,
        maxSourceBytes: stored.payload.scope.maxSourceBytes,
        maxContextPaths: maxContextPaths === undefined ? stored.payload.scope.maxContextPaths : contextPathLimit,
        sourceRecovery: stored.payload.scope.sourceRecovery,
        previousContext: previousSourceContext(stored.payload),
        automaticScope: stored.payload.scope.automatic,
        continuation: continuation || Boolean(stored.payload.continuation),
        selectionReason: stored.diagnostics?.selectionReason,
        renewalReason: newSurroundingSelectors.size ? "surrounding-evidence"
          : hasLimitChange ? "selector-limit-changed" : hasContextChanges ? "context-enrichment" : "bounded-continuation",
        previousRequestId: stored.payload.requestId,
      });
      if (newSurroundingSelectors.size) {
        requireNewSurroundingEvidence(stored.payload, result.payload, newSurroundingSelectors);
      }
      const nextRequestPath = join(target.cacheDirectory, "requests", requestFileName(target.checkId, result.requestId));
      await persistRequest(target.cacheDirectory, target.checkId, nextRequestPath, result.stored, finalResult);
      const pending = requestEnvelope(result.payload, nextRequestPath);
      if (finalResult) {
        pending.evaluation = { mode: "agentic", requestId: target.requestId, supersededBy: result.requestId };
      }

      return pending;
    });
  } catch (error) {
    return requestBlock(target.checkId, error);
  }
}

export async function recordSemanticReviewPage({ cwd, page }) {
  if (!page || !Number.isSafeInteger(page.index) || !Number.isSafeInteger(page.count)
    || page.index < 0 || page.count < 1 || page.index >= page.count
    || !/^[a-f0-9]{64}$/.test(page.viewFingerprint)) {
    throw new Error("semantic review page identity is invalid");
  }

  const target = await loadRequestForOperation({ cwd, requestPath: page.path });
  if (page.requestId !== target.requestId) {
    throw new Error("semantic review page requestId does not match its request path");
  }

  await withCheckLock(target.cacheDirectory, target.checkId, async () => {
    const { currentState, stored } = await readStoredRequest(target.cacheDirectory, target.checkId, target.requestId);
    const isBatch = page.batchIndex !== undefined;
    if (isBatch) continuationBatch(stored.payload, page.batchIndex);
    const previous = isBatch ? currentState.batchPagePresentations?.[page.batchIndex] : currentState.pagePresentation;
    let deliveredPages = [];
    if (previous?.viewFingerprint === page.viewFingerprint && previous.count === page.count) {
      deliveredPages = previous.deliveredPages;
    }

    const delivered = new Set(deliveredPages);
    delivered.add(page.index);
    const presentation = {
      viewFingerprint: page.viewFingerprint,
      count: page.count,
      deliveredPages: [...delivered].sort((left, right) => left - right),
      totalBytes: page.totalBytes,
      deliveries: (previous?.viewFingerprint === page.viewFingerprint ? previous.deliveries ?? deliveredPages.length : 0) + 1,
    };
    const nextState = { ...currentState };
    if (isBatch) {
      nextState.batchPagePresentations = { ...currentState.batchPagePresentations, [page.batchIndex]: presentation };
    } else {
      nextState.pagePresentation = presentation;
    }
    await atomicWrite(statePath(target.cacheDirectory, target.checkId), JSON.stringify(nextState));
  });
}

function reviewPageProgress(view, state) {
  const presentation = view.batchIndex === undefined
    ? state.pagePresentation
    : state.batchPagePresentations?.[view.batchIndex];
  const sameView = presentation?.viewFingerprint === view.viewFingerprint && presentation.count === view.count;
  const delivered = new Set(sameView ? presentation.deliveredPages : []);
  let firstUnreadPage = 0;
  while (delivered.has(firstUnreadPage)) firstUnreadPage += 1;
  let repeatedPages = 0;
  if (sameView) {
    repeatedPages = Math.max(0, (presentation.deliveries ?? delivered.size) - delivered.size);
  }

  return {
    uniquePages: delivered.size,
    repeatedPages,
    nextPage: firstUnreadPage < view.count ? firstUnreadPage : null,
  };
}

function diagnosticNextAction(superseded, phase) {
  if (superseded || phase === "reading-pages") {
    return "resume-review";
  }
  if (phase === "context-recovery") {
    return "recover-context";
  }
  if (phase === "awaiting-assessment") {
    return "evaluate";
  }

  return null;
}

// Observation only: never reconciles scope, records page delivery, or approves freshness.
export async function readSemanticDiagnostics({ cwd, requestPath }) {
  const target = await loadRequestForOperation({
    cwd,
    requestPath,
  });
  const state = await readRequiredCurrentState(target.cacheDirectory, target.checkId);
  const { stored, currentState, requestPath: currentPath } = await readStoredRequest(
    target.cacheDirectory,
    target.checkId,
    state.requestId,
    {
      requireCurrent: false,
    },
  );
  const result = requestEnvelope(stored.payload, currentPath, currentState);
  const view = paginateSemanticReview(result);
  const progress = reviewPageProgress(view, currentState);
  const superseded = target.requestId !== currentState.requestId;
  const diagnostics = currentState.diagnostics;
  const wallAgeMs = diagnostics ? Math.max(0, (diagnostics.completedAt ?? Date.now()) - diagnostics.createdAt) : null;
  const status = currentState.consumed ? currentState.finalResult.status : "PENDING";
  let phase = "awaiting-assessment";
  if (currentState.consumed) {
    phase = "complete";
  } else if (result.reviewRequest.missingContext.length) {
    phase = "context-recovery";
  } else if (progress.nextPage !== null) {
    phase = "reading-pages";
  }

  const nextAction = diagnosticNextAction(superseded, phase);
  return {
    checkId: target.checkId,
    requestedId: target.requestId,
    currentId: currentState.requestId,
    superseded,
    status,
    phase,
    nextAction,
    freshness: "not-checked",
    selection: {
      reason: diagnostics?.selectionReason ?? "unrecorded",
      changedPaths: stored.payload.scope.changedPaths.length,
      contextSelectors: stored.payload.scope.contextPaths.length
        + (stored.payload.scope.callerContextPaths?.length ?? 0)
        + (stored.payload.scope.externalContextPaths?.length ?? 0)
        + (stored.payload.scope.surroundingPaths?.length ?? 0),
    },
    renewal: {
      reason: diagnostics?.renewalReason ?? "unrecorded",
      previousRequestId: diagnostics?.previousRequestId ?? null,
    },
    progress: {
      payloadBytes: view.totalBytes,
      pages: view.count,
      ...progress,
      batchIndex: view.batchIndex ?? null,
      batches: stored.payload.continuation?.batches.length ?? 0,
      completedBatches: Object.keys(currentState.batchAssessments ?? {}).length,
    },
    timing: {
      wallAgeMs,
      captureMs: diagnostics?.captureMs ?? null,
      coordinatorMs: diagnostics?.coordinatorMs ?? null,
      unclassifiedMs: diagnostics ? Math.max(0, wallAgeMs - diagnostics.coordinatorMs) : null,
      operations: diagnostics?.operations ?? null,
    },
  };
}

function missingReviewPages(presentation) {
  if (!presentation) return [];

  if (!Number.isSafeInteger(presentation.count) || presentation.count < 1
    || !Array.isArray(presentation.deliveredPages)
    || presentation.deliveredPages.some(index => !Number.isSafeInteger(index) || index < 0 || index >= presentation.count)) {
    throw new Error("semantic review page presentation state is invalid");
  }

  const delivered = new Set(presentation.deliveredPages);
  const missing = [];
  for (let index = 0; index < presentation.count; index += 1) {
    if (!delivered.has(index)) missing.push(index);
  }
  return missing;
}

export async function completeSemanticEvaluation({ cwd, requestPath, assessment, waiver }) {
  let target;
  try {
    target = await loadRequestForOperation({ cwd, requestPath });
  } catch (error) {
    if (error instanceof InvalidSemanticRequestFilename) {
      throw error;
    }

    return requestBlock(undefined, error);
  }

  if (target.checkId === waiver?.id) {
    return waivedVerificationResult(waiver);
  }

  let assessmentLease;
  try {
    return await withCheckLock(target.cacheDirectory, target.checkId, async () => {
      const { result: reconciled, stored, currentState } = await reconcileRequest(target);
      if (reconciled) return reconciled;
      if (stored.payload.continuation && process.env.OMP_VERIFIER_FRESH_REVIEWER !== target.absoluteRequestPath) {
        assessmentLease = await tryClaimRequestLease(target.absoluteRequestPath);
        if (!assessmentLease) {
          return {
            id: target.checkId,
            status: "PENDING",
            summary: "A fresh reviewer owns this checkpoint; this assessment was not applied",
            nextCheck: "Wait for the existing handoff command to return before resuming this review.",
          };
        }
      }

      const batchIndex = assessment?.batchIndex;
      const presentation = batchIndex === undefined
        ? currentState.pagePresentation
        : currentState.batchPagePresentations?.[batchIndex];
      const missingPages = missingReviewPages(presentation);
      if (missingPages.length > 0) {
        return {
          ...requestEnvelope(stored.payload, target.absoluteRequestPath, currentState, batchIndex),
          reviewProgress: {
            nextPage: missingPages[0],
            missingPages,
          },
        };
      }

      if (!stored.payload.continuation && stored.payload.missingContext.length
        && (assessment?.status === "PASS" || assessment?.status === "FAIL")) {
        const { context, standard } = stored.payload;
        const recoverablePaths = new Set(context.changedCode
          .filter(record => record.rangeRecovery)
          .map(record => record.path));
        const nonCallerRequirements = standard.requiredContext.filter(required => required !== "callers");

        // Range recovery permits another capture attempt, not a source verdict.
        // Keep capacity failures and every other required-evidence guard intact.
        const otherMissingContext = semanticContextMissing(nonCallerRequirements, {
          context: {
            ...context,
            missingChangedPaths: context.missingChangedPaths.filter(path => !recoverablePaths.has(path)),
          },
        });

        if (otherMissingContext.length === 0) {
          return requestEnvelope(stored.payload, target.absoluteRequestPath);
        }
      }

      let result;
      try {
        result = normalizeSemanticAssessment(assessment, stored.payload, currentState);
      } catch (error) {
        const invalid = blocked(target.checkId, "Semantic assessment is invalid", error.message);
        return {
          ...invalid,
          evaluation: {
            mode: "agentic",
            requestId: stored.payload.requestId,
          },
          nextCheck: "Read the current request with review, recover any missing context, and correct the assessment using its requestId and exact captured source lines. Resubmit with evaluate; this rejected assessment has not consumed the request.",
        };
      }
      if (batchIndex !== undefined) {
        const checkpoint = { ...result, crossBatchNotes: assessment.crossBatchNotes };
        const nextState = {
          ...currentState,
          batchAssessments: { ...currentState.batchAssessments, [batchIndex]: checkpoint },
        };
        // The aggregate ledger changed. Its old receipts cannot acknowledge the new one.
        delete nextState.pagePresentation;
        const pending = requestEnvelope(stored.payload, target.absoluteRequestPath, nextState);
        await atomicWrite(statePath(target.cacheDirectory, target.checkId), JSON.stringify(nextState));
        return pending;
      }
      const finalResult = finalAssessmentResult(stored.payload, result, currentState);
      const finalResultHash = priorAssessmentResultHash(stored, currentState.requestHash, finalResult);
      await atomicWrite(statePath(target.cacheDirectory, target.checkId), JSON.stringify({
        ...currentState,
        consumed: true,
        finalResult,
        ...(finalResultHash ? { finalResultHash } : {}),
      }));
      return finalResult;
    });
  } catch (error) {
    return requestBlock(target.checkId, error);
  } finally {
    await assessmentLease?.close();
  }
}
