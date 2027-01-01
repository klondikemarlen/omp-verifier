import { checkProjectFormat } from "#root/omp-plugin/project-format.js";
import { changedProjectPaths } from "#root/omp-plugin/verifications.js";

try {
  let root = process.cwd();
  let paths;
  if (process.env.OMP_VERIFIER_CHANGED_PATHS !== undefined) {
    paths = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
  } else {
    const workspace = await changedProjectPaths(root);
    if (workspace.error) throw new Error(workspace.error);
    root = workspace.repositoryRoot;
    paths = workspace.paths;
  }
  const result = await checkProjectFormat(root, paths);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (["FAIL", "BLOCKED", "ERROR"].includes(result.status)) {
    process.exitCode = 1;
  }
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({ status: "BLOCKED", summary: "Formatting could not run", evidence: error.message.slice(0, 4000) })}\n`,
  );
  process.exitCode = 1;
}
