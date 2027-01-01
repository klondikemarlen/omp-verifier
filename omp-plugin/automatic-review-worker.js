import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import {
  readReviewerFrame,
  readReviewerPromptOutcome,
  reviewerEnvironment,
  runReviewerProcess,
} from "#root/omp-plugin/reviewer-process.js";

import { AutomaticReviewIssue } from "#root/omp-plugin/automatic-review-issue.js";

const CONFIG_PATH = fileURLToPath(new URL("./one-shot-reviewer.omp.yml", import.meta.url));
const AUTOMATIC_CONFIG_PATH = fileURLToPath(new URL("./automatic-review.omp.yml", import.meta.url));

export async function runAutomaticReviewWorker({
  cwd,
  model,
  instructions,
  message,
  signal,
  authorizeEvidence,
  investigate,
  citationCorrection,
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
      let lookupToolsActive = false;

      async function request(type, fields = {}, queuedLookups) {
        send({ type, id: type, ...fields });
        const frame = await readReviewerFrame(frames, (event) => {
          if (event.type === "host_tool_call") {
            if (!queuedLookups) throw new AutomaticReviewIssue("Unexpected draft tool request");
            queuedLookups.push(event);
          }
          return event.type === "response" && event.id === type;
        });
        if (!frame.success) throw new AutomaticReviewIssue(`OMP could not complete ${type}`);
        return frame.data;
      }

      async function sendLookupResult(call, evidence) {
        if (!(await authorizeEvidence())) {
          throw new AutomaticReviewIssue("Draft review permission changed", "BLOCKED");
        }
        signal.throwIfAborted();
        const text = JSON.stringify(evidence);
        send({
          type: "host_tool_result",
          id: call.id,
          result: {
            content: [
              {
                type: "text",
                text,
              },
            ],
          },
        });
      }

      async function handleLookup(call) {
        if (!investigate) throw new AutomaticReviewIssue("Unexpected draft tool request");

        const evidence = await investigate.respond(call);
        if (lookupToolsActive && evidence.remainingLookups === 0) {
          // Withdraw tools before releasing the last result so the next model call can give a verdict.
          // Calls already emitted in this batch still need their own budget-exhausted responses.
          const queuedLookups = [];
          await request("set_host_tools", { tools: [] }, queuedLookups);
          lookupToolsActive = false;
          await sendLookupResult(call, evidence);
          for (const queued of queuedLookups) {
            const denial = await investigate.respond(queued);
            await sendLookupResult(queued, denial);
          }
          return;
        }
        await sendLookupResult(call, evidence);
      }

      async function prompt(id, text, onLookup) {
        if (!(await authorizeEvidence())) return;

        signal.throwIfAborted();
        send({ type: "prompt", id, message: text });
        const result = await readReviewerPromptOutcome(frames, id, onLookup);
        requireCompletedReview(result);
        const data = await request("get_last_assistant_text");
        if (typeof data?.text !== "string") throw new AutomaticReviewIssue("Automatic model review returned no text");
        return data.text;
      }
      try {
        const state = await request("get_state");
        if (state.dumpTools?.length !== 0) {
          throw new AutomaticReviewIssue("OMP could not confirm a tool-free automatic review worker");
        }
        if (`${state.model?.provider}/${state.model?.id}` !== selector) {
          throw new AutomaticReviewIssue("OMP could not confirm the selected automatic review model");
        }
        if (state.configuredThinkingLevel !== effort) {
          throw new AutomaticReviewIssue(`OMP could not confirm thinking level ${effort}`);
        }

        const thinking = state.model.thinking;
        if (state.model.transport !== "pi-native" && (thinking?.unverified || thinking?.dialectUnverified)) {
          throw new AutomaticReviewIssue("The selected model needs a configured thinking dialect", "BLOCKED");
        }
        await request("set_event_filter", { events: [] });
        if (investigate) {
          await request("set_host_tools", { tools: investigate.tools });
          lookupToolsActive = true;
        }
        reply = await prompt("automatic-review", message, handleLookup);
        if (investigate && citationCorrection && reply !== undefined) {
          const correction = await citationCorrection(reply);
          if (correction) {
            if (lookupToolsActive) {
              await request("set_host_tools", { tools: [] });
            }
            reply = await prompt("automatic-review-correction", correction, rejectLookup);
          }
        }
        child.stdin.end();
      } finally {
        lines.close();
        child.stdout.resume();
      }
    },
  });
  return reply;
}

// These messages reach the report. Never include provider text or arbitrary frame fields.
function requireCompletedReview(result) {
  const isResponse = result.type === "response";
  const isResult = result.type === "prompt_result";
  const completed = isResult && result.status === "completed";

  if (isResponse && result.success === false) {
    throw new AutomaticReviewIssue("OMP rejected the automatic review prompt");
  } else if (isResponse && result.success === true && result.data?.agentInvoked === false) {
    throw new AutomaticReviewIssue("OMP handled the review prompt without invoking an agent");
  } else if (isResult && result.status === "aborted") {
    throw new AutomaticReviewIssue("OMP aborted the automatic review prompt");
  } else if (isResult && result.status === "error" && result.error?.httpStatus === 429) {
    throw new AutomaticReviewIssue("OMP reported an automatic review error (HTTP 429)");
  } else if (isResult && result.status === "error") {
    throw new AutomaticReviewIssue("OMP reported an automatic review error");
  } else if (completed && result.agentInvoked === false) {
    throw new AutomaticReviewIssue("OMP completed the review prompt without invoking an agent");
  } else if (completed && result.agentInvoked === true && result.sessionSettled === true) {
    return;
  } else if (completed && result.agentInvoked === true) {
    throw new AutomaticReviewIssue("The review agent completed but OMP did not confirm session settlement");
  } else {
    throw new AutomaticReviewIssue("Automatic review prompt outcome is unknown");
  }
}

function rejectLookup() {
  throw new AutomaticReviewIssue("Unexpected draft tool request");
}
