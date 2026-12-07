export default function registerOneShotReviewerGuard(pi) {
  // The required CLI flag also makes startup fail if OMP cannot load this extension.
  const exactModelFlag = "verifier-exact-model";
  pi.registerFlag(exactModelFlag, {
    type: "string",
  });

  pi.on("session_start", async () => {
    // --tools=bash alone does not exclude registered extension and MCP tools.
    await pi.setActiveTools(["bash"]);
  });

  pi.on("tool_call", event => {
    if (event.toolName !== "bash") {
      return { block: true, reason: "The one-shot verifier may only use Bash." };
    }
  });

  pi.on("before_subagent_spawn", () => ({
    block: true,
    reason: "The one-shot verifier may not launch subagents.",
  }));

  pi.on("before_provider_request", (_event, { model }) => {
    if (!model || `${model.provider}/${model.id}` !== pi.getFlag(exactModelFlag)) {
      // Extension handler exceptions are not a guaranteed veto on provider requests.
      process.exit(78);
    }
  });
}
