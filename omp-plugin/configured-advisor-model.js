import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { isOneShotModelSelector } from "#root/omp-plugin/one-shot-reviewer-process.js";

export async function configuredAdvisorModel(cwd) {
  let settings;
  try {
    const { stdout } = await execFileAsync("omp", ["config", "get", "modelRoles", "--json"], {
      cwd,
      timeout: 10_000,
    });
    settings = JSON.parse(stdout);
  } catch {
    throw new Error("Could not read `omp config get modelRoles --json` in the owning checkout; retry the same request after restoring configuration access.");
  }

  const selector = settings?.value?.advisor;
  if (!isOneShotModelSelector(selector)) {
    throw new Error("Set modelRoles.advisor to an exact provider/model with optional effort, or pass an explicit --model for this request.");
  }
  return selector;
}

const execFileAsync = promisify(execFile);

export default configuredAdvisorModel;
