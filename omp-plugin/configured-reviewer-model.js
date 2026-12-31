import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { isOneShotModelSelector } from "#root/omp-plugin/one-shot-reviewer-process.js";

export class ReviewerModelLookupError extends Error {}

async function configuredReviewerModel(cwd, role) {
  let settings;
  try {
    const { stdout } = await execFileAsync("omp", ["config", "get", "modelRoles", "--json"], {
      cwd,
      timeout: 10_000,
    });
    settings = JSON.parse(stdout);
  } catch {
    throw new ReviewerModelLookupError("Could not read reviewer model settings from OMP");
  }

  const selector = settings?.value?.[role];
  if (!isOneShotModelSelector(selector) || selector.startsWith("devin/")) {
    throw new Error(
      `Set modelRoles.${role} to an eligible exact provider/model with optional effort, or pass an explicit --model for this request.`,
    );
  }
  return selector;
}

const execFileAsync = promisify(execFile);

export default configuredReviewerModel;
