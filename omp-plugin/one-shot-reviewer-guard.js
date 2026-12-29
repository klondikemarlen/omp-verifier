import { writeSync } from "node:fs";

export default function registerOneShotReviewerGuard(pi) {
  // The required CLI flag also makes startup fail if OMP cannot load this extension.
  const exactModelFlag = "verifier-exact-model";
  pi.registerFlag(exactModelFlag, {
    type: "string",
  });

  const fallbackModels = new Set();

  pi.on("session_start", async () => {
    // --tools=bash alone does not exclude registered extension and MCP tools.
    await pi.setActiveTools(["bash"]);
  });

  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash") {
      return { block: true, reason: "The one-shot verifier may only use Bash." };
    }
  });

  pi.on("before_subagent_spawn", () => ({
    block: true,
    reason: "The one-shot verifier may not launch subagents.",
  }));

  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") {
      return;
    }
    writeSync(3, `${message.provider}/${message.model}\n`);
  });

  pi.on("retry_fallback_applied", ({ role, to }, { model }) => {
    // OMP switches before announcing the hop. Use its resolved ID: a colon can be part of a local model tag.
    // Fireworks Fast degradation emits the same event without consulting a configured chain.
    if (!role || role === "fireworks-fast" || !to || !model) return;
    fallbackModels.add(`${model.provider}/${model.id}`);
  });

  pi.on("before_provider_request", (_event, { model }) => {
    const selector = model && `${model.provider}/${model.id}`;
    if (!selector || (selector !== pi.getFlag(exactModelFlag) && !fallbackModels.has(selector))) {
      // Extension handler exceptions are not a guaranteed veto on provider requests.
      process.exit(78);
    }
  });
}
