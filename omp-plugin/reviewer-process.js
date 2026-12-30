import { spawn } from "node:child_process";

export const REVIEW_TIMEOUT_MS = 10 * 60_000;
const TERMINATION_GRACE_MS = 5_000;

export class ReviewerTimeout extends Error {}

export async function runReviewerProcess({
  cwd,
  env,
  args,
  name,
  stdout = "ignore",
  metadata = "ignore",
  exchange,
  timeoutMs = REVIEW_TIMEOUT_MS,
  signal,
}) {
  signal?.throwIfAborted();
  const grouped = process.platform !== "win32";
  const child = spawn("omp", args, {
    cwd,
    env,
    detached: grouped,
    stdio: ["pipe", stdout, "ignore", metadata],
  });

  await new Promise((resolve, reject) => {
    let failure;
    let launchError;
    let forceTermination;
    let terminationError;
    let exited = false;
    let stdinError;
    let optionalDrainDeadline;

    function terminate(signal) {
      if (!child.pid) return;

      try {
        if (grouped) {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch (error) {
        if (error.code !== "ESRCH") terminationError = error;
      }
    }

    function stop(signal, error) {
      if (failure || exited) return;

      failure = error;
      terminate(signal);
      forceTermination = setTimeout(() => terminate("SIGKILL"), TERMINATION_GRACE_MS);
    }

    function cancel(signal) {
      stop(signal, new Error(`${name} was cancelled (${signal})`));
    }

    function finishOptionalExchange({ input, response, timeoutMs }) {
      // OMP drains accepted RPC commands after EOF. Bound that drain without waiving a clean exit.
      optionalDrainDeadline = setTimeout(() => {
        stop("SIGTERM", new Error(`${name} did not exit after requesting optional session stats`));
      }, timeoutMs);
      child.stdin.end(input);
      return response.catch(() => undefined);
    }

    const abort = () => stop("SIGTERM", signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const deadline = setTimeout(() => {
      stop("SIGTERM", new ReviewerTimeout(`${name} timed out after ${timeoutMs / 1000} seconds`));
    }, timeoutMs);
    if (!signal) {
      process.on("SIGINT", cancel);
      process.on("SIGTERM", cancel);
    }
    child.once("error", (error) => {
      launchError = error;
    });
    child.stdin.on("error", (error) => {
      if (optionalDrainDeadline) return;

      stdinError = new Error(`Could not deliver the ${name.toLowerCase()} handoff (${error.code})`);
      if (error.code !== "EPIPE") stop("SIGTERM", stdinError);
    });
    child.once("exit", () => {
      exited = true;
      // Descendants may keep the protocol pipe open after OMP exits.
      terminate("SIGKILL");
    });

    const protocol = Promise.resolve()
      .then(() => exchange(child, finishOptionalExchange))
      .catch((error) => {
        stop("SIGTERM", error);
        return error;
      });
    child.once("close", async (code, exitSignal) => {
      exited = true;
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
      signal?.removeEventListener("abort", abort);
      clearTimeout(deadline);
      clearTimeout(forceTermination);
      clearTimeout(optionalDrainDeadline);
      const protocolError = await protocol;

      if (launchError) {
        reject(new Error(`Could not start ${name.toLowerCase()} with omp: ${launchError.code}`));
      } else if (terminationError) {
        reject(new Error(`Could not terminate the ${name.toLowerCase()}: ${terminationError.code}`));
      } else if (failure) {
        reject(failure);
      } else if (exitSignal) {
        reject(new Error(`${name} ended with signal ${exitSignal}`));
      } else if (code !== 0) {
        reject(new Error(`${name} exited with status ${code}`));
      } else if (stdinError) {
        reject(stdinError);
      } else if (protocolError) {
        reject(protocolError);
      } else {
        resolve();
      }
    });
  });
}

export async function readReviewerFrame(frames, matches) {
  while (true) {
    const { value, done } = await frames.next();
    if (done) throw new Error("Reviewer exited without completing its OMP protocol");

    let frame;
    try {
      frame = JSON.parse(value);
    } catch {
      continue;
    }
    if (frame && matches(frame)) return frame;
  }
}

export async function readReviewerPromptOutcome(frames, id, handleTool) {
  function matches(frame) {
    if (handleTool && frame.type === "host_tool_call") return true;
    if (frame.id !== id) return false;
    if (frame.type === "prompt_result") return true;
    return (
      frame.type === "response" && frame.command === "prompt" && (!frame.success || frame.data?.agentInvoked === false)
    );
  }
  while (true) {
    const frame = await readReviewerFrame(frames, matches);
    if (frame.type !== "host_tool_call") return frame;
    await handleTool(frame);
  }
}

export function reviewerEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("OMP_INSTANCE_CONTROL")) delete env[key];
  }
  delete env.OMP_BASH_SESSION;
  delete env.PI_CODING_AGENT_SESSION_DIR;
  delete env.PI_SESSION_DIR;
  delete env.PI_SESSION_FILE;
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_ORIGIN;
  delete env.PI_TOOL_CALL_ID;
  delete env.OMP_VERIFIER_ASSESSMENT_OWNER;
  delete env.OMP_VERIFIER_CHANGED_PATHS;
  delete env.OMP_VERIFIER_FRESH_REVIEWER;
  delete env.OMP_VERIFIER_LINT_RESTART_DIRECTORY;
  delete env.OMP_VERIFIER_ONE_SHOT_REQUEST;
  delete env.OMP_VERIFIER_PR_SCOPE;
  return env;
}
