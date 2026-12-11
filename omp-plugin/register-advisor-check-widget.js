import { watchAutomaticTiming } from "#root/omp-plugin/timing-history.js";
import { formatScopedFinding, observeScopedFinding } from "#root/omp-plugin/verification-progress.js";

export function registerAdvisorCheckWidget(pi) {
  const observations = new Map();

  function stopObserving(toolCallId) {
    const observation = observations.get(toolCallId);
    if (!observation) return;

    observations.delete(toolCallId);
    setCheckLine(observation, undefined);
    observation.dispose?.();
    observation.disposeFinding?.();
  }

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash" || ctx.agent?.name !== "advisor" || !ctx.hasUI || ctx.mode !== "tui") return;

    const { toolCallId } = event;
    if (!toolCallId || observations.has(toolCallId)) return;

    const agentDir = ctx.agentDir || pi.pi.getAgentDir();
    // Cheap prefilter only. A matching timing record, not shell text, identifies the run.
    if (!event.input?.command?.includes("automatic")) return;

    const observation = {
      key: `verifier:advisor-check:${toolCallId}`,
      ui: ctx.ui,
      line: undefined,
      dispose: undefined,
    };
    observations.set(toolCallId, observation);

    try {
      const dispose = await watchAutomaticTiming(agentDir, toolCallId, (run, finding) => {
        if (observations.get(toolCallId) !== observation) return;

        if (run.coordinatorMs !== null || run.cancelledAfterMs !== undefined) {
          stopObserving(toolCallId);
          return;
        }

        const check = run.checks.findLast(candidate => candidate.status === "STARTED");
        observation.checkLine = startedCheckLine(check, run.id);
        if (observation.findingToken !== finding?.token) {
          observeFinding(toolCallId, observation, finding).catch(() => {});
        } else if (!observation.showingFinding) {
          setCheckLine(observation, observation.checkLine);
        }
      }, { findings: true });
      if (observations.get(toolCallId) === observation) {
        observation.dispose = dispose;
      } else {
        dispose();
      }
    } catch {
      // Timing storage is optional; never turn an observation failure into a Bash preflight error.
      if (observations.get(toolCallId) === observation) {
        stopObserving(toolCallId);
      }
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "bash" || ctx.agent?.name !== "advisor") return;

    // A background-job notice also ends this call's widget, without asserting a check outcome.
    stopObserving(event.toolCallId);
  });

  pi.on("session_shutdown", () => {
    for (const toolCallId of observations.keys()) {
      stopObserving(toolCallId);
    }
  });

  async function observeFinding(toolCallId, observation, finding) {
    observation.disposeFinding?.();
    observation.disposeFinding = undefined;
    observation.findingToken = finding?.token;
    observation.showingFinding = false;
    setCheckLine(observation, observation.checkLine);
    if (!finding) return;

    function isLatest() {
      return observations.get(toolCallId) === observation && observation.findingToken === finding.token;
    }

    const dispose = await observeScopedFinding(finding, () => {
      if (!isLatest()) return;

      observation.showingFinding = false;
      setCheckLine(observation, observation.checkLine);
    });
    if (!dispose) return;
    if (!isLatest()) {
      dispose();
      return;
    }

    observation.disposeFinding = dispose;
    observation.showingFinding = true;
    setCheckLine(observation, formatScopedFinding(finding));
  }
}

function startedCheckLine(check, runId) {
  if (!check) return;

  let line = `Check ${check.id} started`;
  if (check.timeoutMs !== undefined) {
    const budget = check.timeoutMs >= 1000 ? `${check.timeoutMs / 1000} s` : `${check.timeoutMs} ms`;
    line += ` (budget: ${budget})`;
  }
  return `${line} · /verifier timings ${runId}`;
}

function setCheckLine(observation, line) {
  if (observation.line === line) return;

  observation.line = line;
  try {
    if (line === undefined) {
      observation.ui.setWidget(observation.key, undefined);
    } else {
      observation.ui.setWidget(observation.key, [line]);
    }
  } catch {
    // Widget failures must not affect verification or guide its outcome.
  }
}
