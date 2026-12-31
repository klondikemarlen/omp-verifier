#!/usr/bin/env node
import { resolve } from "node:path";
import { Command, CommanderError } from "commander";

import { registerFindingsReportCommands } from "#root/bin/findings-report-commands.js";
import { registerLifecycleCommands } from "#root/bin/lifecycle-commands.js";
import { registerSemanticCommands } from "#root/bin/semantic-commands.js";
import {
  backgroundReport,
  registerVerificationCommands,
  VerificationUsageError,
} from "#root/bin/verification-commands.js";
import { InvalidSemanticRequestFilename, isOwnedReviewSuccessor } from "#root/omp-plugin/semantic-evaluations.js";

const program = new Command()
  .name("omp-verifier")
  .description("Run declared verification checks and manage their evidence")
  .showHelpAfterError()
  .exitOverride();

registerVerificationCommands(program);
registerSemanticCommands(program);
registerLifecycleCommands(program);
registerFindingsReportCommands(program);

// The fresh session owns an existing review, not another coordinator run.
program.hook("preAction", async (_program, command) => {
  const boundRequest = process.env.OMP_VERIFIER_ONE_SHOT_REQUEST;
  if (!boundRequest) return;

  const options = command.opts();
  const requestPath = resolve(command.args[0] ?? "");
  if (
    !["review", "evaluate", "diagnostics"].includes(command.name()) ||
    options.continue ||
    options.request ||
    options.maxContextPaths !== undefined ||
    (options.context?.length && !process.env.OMP_VERIFIER_ASSESSMENT_OWNER) ||
    options.callerContext?.length ||
    options.externalContext?.length ||
    (requestPath !== boundRequest &&
      !(await isOwnedReviewSuccessor({ cwd: process.cwd(), requestPath, initialPath: boundRequest })))
  ) {
    throw new Error(
      "Fresh reviewer may only inspect or evaluate its handed-off request; return to the owning session for renewal",
    );
  }
});

try {
  await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode === 0 ? 0 : 2;
  } else {
    process.stderr.write(`${error.message}\n`);
    if (error instanceof InvalidSemanticRequestFilename) {
      process.stderr.write(
        "Retry the last page footer's exact Next command, or copy the complete request path from the coordinator's response.\n",
      );
    }
    process.exitCode = 2;
  }
  if (
    backgroundReport &&
    process.exitCode === 2 &&
    (error instanceof CommanderError || error instanceof VerificationUsageError)
  ) {
    const [usageError] = error.message.split("\n");
    process.stdout.write(JSON.stringify({ usageError }));
  }
}
