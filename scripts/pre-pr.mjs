import { join } from "node:path";
import { fileURLToPath } from "node:url";

import manifest from "../package.json" with { type: "json" };
import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { formatVerificationResults } from "#root/omp-plugin/reporters.js";
import { runVerificationCheck } from "#root/omp-plugin/verifications.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const base = process.env.PRE_PR_BASE ?? "origin/main";

try {
  const revision = (await deliveryGit(root, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`])).trim();
  const mergeBase = (await deliveryGit(root, ["merge-base", revision, "HEAD"])).trim();
  const tracked = await deliveryGit(root, ["diff", "--no-renames", "--name-only", "-z", mergeBase, "--"]);
  const untracked = await deliveryGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const paths = [...new Set([...gitFields(tracked), ...gitFields(untracked)])];

  for (const id of ["verifier:project-format", "verifier:project-lint"]) {
    const check = manifest.omp.verifications.find((entry) => entry.id === id);
    if (check?.cost !== "low" || !check.entry || check.mode) throw new Error(`Expected a low-cost executable: ${id}`);

    // The release gate requires full ESLint even on a docs-only change.
    const inputs = id === "verifier:project-lint" ? ["package.json"] : paths;
    const result = await runVerificationCheck({ ...check, entryPath: join(root, check.entry) }, root, inputs);
    if (!result && id === "verifier:project-format") {
      console.log(`N/A ${id}: no applicable files`);
      continue;
    }
    if (!result) throw new Error(`Required ${id} did not run`);
    console.log(formatVerificationResults([result]));
    if (result.status !== "PASS") process.exitCode = 1;
  }
} catch (error) {
  console.error(`BLOCKED pre-PR Budget (base ${base}): ${error.message}`);
  process.exitCode = 1;
}
