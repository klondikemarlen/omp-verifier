export default function registerOneShotReviewerGuard(pi) {
  // The required CLI flag also makes startup fail if OMP cannot load this extension.
  const exactModelFlag = "verifier-exact-model";
  pi.registerFlag(exactModelFlag, {
    type: "string",
  });

  // Selectors the host's own retry fallback chain announced for this session.
  // The host awaits extension handlers before retrying, so an announced
  // fallback always precedes the retried request's provider hook.
  const fallbackSelectors = new Set();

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

  pi.on("retry_fallback_applied", event => {
    if (typeof event?.to === "string") fallbackSelectors.add(event.to);
  });

  pi.on("before_provider_request", (_event, { model }) => {
    const exact = pi.getFlag(exactModelFlag);
    if (!model || !reviewerModelAllowed(`${model.provider}/${model.id}`, exact, fallbackSelectors)) {
      // Extension handler exceptions are not a guaranteed veto on provider requests.
      process.exit(78);
    }
  });
}

function reviewerModelAllowed(selector, exact, fallbackSelectors) {
  if (selector === exact) return true;
  for (const fallback of fallbackSelectors) {
    if (fallback === selector || fallback.startsWith(`${selector}:`) || fallback.startsWith(`${selector}@`)) {
      return true;
    }
  }
  return false;
}
