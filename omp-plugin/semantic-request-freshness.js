import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import { deliveryFindingMode } from "#root/omp-plugin/finding-scope.js";
import { validSemanticText } from "#root/omp-plugin/semantic-assessment.js";
import { captureSemanticContext, validateSourceByteLimit } from "#root/omp-plugin/semantic-context.js";
import { validateSemanticContinuation } from "#root/omp-plugin/semantic-continuation.js";
import { loadSemanticContract } from "#root/omp-plugin/semantic-contracts.js";
import { retainedPinnedSupport } from "#root/omp-plugin/semantic-pinned-support.js";
import { SemanticCaptureError } from "#root/omp-plugin/semantic-capture-error.js";

export async function currentDefinition(check) {
  let manifestContents;
  try {
    manifestContents = await readFile(check.manifestPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw new Error("plugin manifest is unavailable", { cause: error });
    }
    throw new SemanticCaptureError("Could not capture the provider manifest", { cause: error });
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestContents);
  } catch (error) {
    throw new Error(`plugin manifest is not valid JSON: ${error.message}`, { cause: error });
  }
  const entries = manifest?.omp?.verifications;
  const entry = Array.isArray(entries) ? entries.find((candidate) => candidate?.id === check.id) : undefined;
  if (!entry || entry.mode !== "agentic") throw new Error("plugin manifest no longer declares this agentic check");

  const packageName = typeof manifest.name === "string" && manifest.name ? manifest.name : check.packageName;
  const contract = await loadSemanticContract({
    checkId: check.id,
    packageName,
    packageVersion: typeof manifest.version === "string" ? manifest.version : undefined,
    packagePath: check.packagePath,
    contractReference: entry.contract,
  });
  const label = validSemanticText(entry.label, "label");
  const description = validSemanticText(entry.description, "description");
  const manifestHash = createHash("sha256").update(manifestContents).digest("hex");
  return {
    label,
    description,
    manifestHash,
    cost: entry.cost,
    contract,
  };
}

export function previousSourceContext(payload) {
  if (!payload?.continuation) return payload?.context;
  return {
    ...payload.context,
    changedCode: payload.continuation.batches.flatMap((batch) => batch.context.changedCode),
    changedCodeCoverage: payload.continuation.batches.flatMap((batch) => batch.context.changedCodeCoverage ?? []),
  };
}

export async function validateFreshness({
  checkId,
  repositoryRoot,
  stored,
  includeReferenceGuides,
  exactChangedPaths,
}) {
  const { payload, runtime } = stored;
  const delivery = payload.scope.automatic?.delivery;
  if (payload.scope.findingMode !== deliveryFindingMode(delivery, payload.scope.changedPaths)) {
    throw new Error(
      "request predates current finding attribution; prepare fresh verification with the complete current scope",
    );
  }
  // Older stored requests have no source cap and retain their original fingerprint shape.
  const usesLegacySourceLimit = payload.scope.maxSourceBytes === undefined;
  const sourceByteLimit = validateSourceByteLimit(payload.scope.maxSourceBytes);
  if (payload.scope.repositoryRoot !== repositoryRoot)
    throw new Error("request project root no longer matches the active project");
  const check = {
    id: checkId,
    packageName: payload.standard.sourceDetails.package,
    packagePath: runtime.packagePath,
    manifestPath: runtime.manifestPath,
  };
  const definition = await currentDefinition(check);
  if (
    definition.manifestHash !== runtime.manifestHash ||
    definition.contract.contractHash !== runtime.contractHash ||
    definition.contract.sourceHash !== runtime.sourceHash
  ) {
    throw new Error("supplied standard or provider manifest changed after the request was prepared");
  }

  const captured = await captureSemanticContext({
    repositoryRoot,
    changedPaths: payload.scope.changedPaths,
    contextPaths: payload.scope.contextPaths,
    callerContextPaths: payload.scope.callerContextPaths,
    externalContextPaths: payload.scope.externalContextPaths,
    pinnedSupportSelectors: retainedPinnedSupport(payload.scope),
    supportHeadCommit: payload.scope.supportHeadCommit,
    externalSnapshot: payload.context.externalContext,
    previousContext: previousSourceContext(payload),
    maxSourceBytes: sourceByteLimit,
    maxContextPaths: payload.scope.maxContextPaths,
    sourceRecovery: payload.scope.sourceRecovery,
    legacyRequest: usesLegacySourceLimit,
    delivery,
    includeReferenceGuides,
    exactChangedPaths,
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
  return definition;
}
