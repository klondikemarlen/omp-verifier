import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import {
  readReviewerFrame,
  readReviewerPromptOutcome,
  reviewerEnvironment,
  runReviewerProcess,
} from "#root/omp-plugin/reviewer-process.js";

const CONFIG_PATH = fileURLToPath(new URL("./one-shot-reviewer.omp.yml", import.meta.url));
const AUTOMATIC_CONFIG_PATH = fileURLToPath(new URL("./automatic-review.omp.yml", import.meta.url));

export async function runAutomaticReviewWorker({
  cwd,
  model,
  instructions,
  message,
  signal,
  authorizeEvidence,
  timeoutMs,
}) {
  const selector = `${model.provider}/${model.id}`;
  const effort = model.reasoning === false ? "off" : "low";
  let reply;
  await runReviewerProcess({
    cwd,
    name: "Automatic model review",
    env: reviewerEnvironment(),
    args: [
      "--mode=rpc",
      "--no-ui",
      "--no-session",
      "--no-pty",
      "--offline",
      "--no-prewalk",
      "--no-tools",
      "--no-context-files",
      "--no-skills",
      "--no-rules",
      "--no-title",
      "--no-extensions",
      `--config=${CONFIG_PATH}`,
      `--config=${AUTOMATIC_CONFIG_PATH}`,
      `--model=${selector}:${effort}`,
      `--system-prompt=${instructions}`,
    ],
    stdout: "pipe",
    signal,
    timeoutMs,
    async exchange(child) {
      const lines = createInterface({ input: child.stdout });
      const frames = lines[Symbol.asyncIterator]();
      const send = (command) => child.stdin.write(`${JSON.stringify(command)}\n`);
      async function request(type, fields = {}) {
        send({ type, id: type, ...fields });
        const frame = await readReviewerFrame(frames, (event) => event.type === "response" && event.id === type);
        if (!frame.success) throw new Error(`OMP could not complete ${type}`);
        return frame.data;
      }
      try {
        const state = await request("get_state");
        if (state.dumpTools?.length !== 0) {
          throw new Error("OMP could not confirm a tool-free automatic review worker");
        }
        if (`${state.model?.provider}/${state.model?.id}` !== selector) {
          throw new Error(`OMP could not confirm the selected model ${selector}`);
        }
        if (state.configuredThinkingLevel !== effort) {
          throw new Error(`OMP could not confirm thinking level ${effort} for ${selector}`);
        }

        const thinking = state.model.thinking;
        if (state.model.transport !== "pi-native" && (thinking?.unverified || thinking?.dialectUnverified)) {
          throw new Error(`${selector} needs a configured thinking dialect before it can run without probes`);
        }
        await request("set_event_filter", { events: [] });
        if (!(await authorizeEvidence())) {
          child.stdin.end();
          return;
        }
        signal.throwIfAborted();
        send({ type: "prompt", id: "automatic-review", message });
        const result = await readReviewerPromptOutcome(frames, "automatic-review");
        if (
          result.type !== "prompt_result" ||
          result.status !== "completed" ||
          result.agentInvoked !== true ||
          result.sessionSettled !== true
        ) {
          throw new Error("OMP did not settle the automatic review prompt");
        }
        const { text } = await request("get_last_assistant_text");
        if (typeof text !== "string") throw new Error("Automatic model review returned no text");
        reply = text;
        child.stdin.end();
      } finally {
        lines.close();
        child.stdout.resume();
      }
    },
  });
  return reply;
}
