import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

import { configurationBaseline } from "#root/omp-plugin/automatic-configuration-evidence.js";
import { runAutomaticModelReview } from "#root/omp-plugin/automatic-model-review.js";
import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";
import { showAutomaticReport } from "#root/omp-plugin/show-automatic-report.js";
import { captureVerificationFreshness, revalidateVerificationResult } from "#root/omp-plugin/verification-freshness.js";
import { readVerifierMode } from "#root/omp-plugin/verifier-mode.js";
import { runAutomaticEditChecks } from "#root/omp-plugin/verifications.js";

const WIDGET = "verifier:automatic";
const MAX_PATHS = 256;

async function currentHead(root) {
  return (await deliveryGit(root, ["rev-parse", "--revs-only", "HEAD"])).trim();
}

async function checkoutSnapshot(root) {
  const [head, status] = await Promise.all([
    currentHead(root),
    deliveryGit(root, [
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=all",
    ]),
  ]);
  const entries = gitFields(status);
  if (entries.length > MAX_PATHS) throw new Error(`Automatic checks observe at most ${MAX_PATHS} changed paths.`);

  const paths = new Map();
  for (const entry of entries) {
    const path = entry.slice(3);
    const info = await lstat(join(root, path), { bigint: true, throwIfNoEntry: false });
    paths.set(path, info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":") : null);
  }

  return { head, paths };
}

async function changedSince(root, before, after) {
  const paths = new Set();
  for (const path of new Set([...before.paths.keys(), ...after.paths.keys()])) {
    if (before.paths.get(path) !== after.paths.get(path)) paths.add(path);
  }
  if (before.head !== after.head) {
    const args = before.head
      ? ["diff", "--no-renames", "--name-only", "-z", before.head, after.head, "--"]
      : ["ls-tree", "-r", "--name-only", "-z", after.head];
    for (const path of gitFields(await deliveryGit(root, args))) paths.add(path);
  }

  return paths;
}

export function supportsAutomaticChecks(ctx) {
  return ctx.agent?.kind !== "sub" && (ctx.mode === "tui" || ctx.mode === "rpc");
}

export async function automaticBudgetCheckout(cwd) {
  let root;
  try {
    root = await deliveryGit(cwd, ["rev-parse", "--show-toplevel"]);
  } catch (error) {
    // Git uses 128 when this directory has no usable working tree.
    if (error.code === 128) return undefined;
    throw error;
  }
  return realpath(root.slice(0, -1));
}

export function registerAutomaticBudget(pi, agentDir) {
  const shutdown = new AbortController();
  let turn;
  let observation;
  let active;
  const queued = new Map();
  let widgetUi;

  function display(ui, lines) {
    widgetUi = ui;
    ui.setWidget(WIDGET, lines);
  }

  function clear() {
    widgetUi?.setWidget(WIDGET, undefined);
    widgetUi = undefined;
  }

  function publishAutomaticError(error, tier) {
    showAutomaticReport(pi, [{ id: "verifier:automatic", status: "BLOCKED", summary: error.message }], {
      tier,
      durationMs: 0,
    });
  }

  async function automaticTier() {
    const { mode, tier } = await readVerifierMode(agentDir);
    if (mode === "automatic") return tier;
  }

  async function drain() {
    if (active || shutdown.signal.aborted) return;
    for (const [projectRoot, job] of queued) {
      queued.delete(projectRoot);
      active = job;
      const { paths, ui, head, tier, review, resolveModel } = job;
      const outdated = () =>
        job.discarded ||
        review.signal.aborted ||
        shutdown.signal.aborted ||
        queued.has(projectRoot) ||
        turn?.projectRoot !== projectRoot;
      try {
        if (outdated()) continue;

        if (paths.size > MAX_PATHS) throw new Error(`Automatic checks are limited to ${MAX_PATHS} changed paths.`);
        const changedPaths = [...paths];
        const scope = { repositoryRoot: projectRoot, changedPaths };
        const freshness = await captureVerificationFreshness(scope);
        if (outdated()) continue;
        if ((await automaticTier()) !== tier) {
          if (!outdated()) clear();
          continue;
        }
        if (outdated()) continue;

        display(ui, ["RUN Verifier · checking changed files…"]);
        const started = performance.now();
        const packageDirectory = runtimePaths(agentDir).packageDirectory;
        const { results, selections } = await runAutomaticEditChecks(projectRoot, changedPaths, {
          tier,
          packageDirectory,
          signal: tier === "quality" ? review.signal : shutdown.signal,
        });
        const observed = { scope, freshness };
        async function isCurrent() {
          if (outdated()) return false;

          const [current, revision] = await Promise.all([
            revalidateVerificationResult(observed),
            currentHead(projectRoot),
          ]);
          if (current !== observed || revision !== head || outdated()) return false;

          return (await automaticTier()) === tier && !outdated();
        }

        const publish = (findings) =>
          showAutomaticReport(pi, findings, { tier, durationMs: Math.round(performance.now() - started) });
        if (!(await isCurrent())) {
          if (!outdated()) clear();
          continue;
        }
        publish(results);
        const findings = runAutomaticModelReview({
          repositoryRoot: projectRoot,
          selections,
          baseline: job.baseline,
          signal: review.signal,
          resolveModel,
          canShareEvidence: isCurrent,
          onStart: (label) => {
            if (!outdated()) display(ui, [`RUN Verifier · reviewing ${label}…`]);
          },
        });
        for await (const finding of findings) {
          if (!(await isCurrent())) break;
          publish([finding]);
        }
        if (!outdated()) clear();
      } catch (error) {
        if (!outdated()) {
          clear();
          const currentTier = await automaticTier().catch(() => undefined);
          if (currentTier === tier && !outdated()) publishAutomaticError(error, tier);
        }
      } finally {
        active = undefined;
      }
    }
  }

  pi.on("before_agent_start", async (event, ctx) => {
    if (!supportsAutomaticChecks(ctx) || shutdown.signal.aborted) return;
    if (observation) await observation;
    const previous = turn;
    const sameDirectory = previous?.cwd === ctx.cwd;
    if (!sameDirectory) {
      active?.review.abort();
      clear();
    }
    const current = {
      cwd: ctx.cwd,
      ui: ctx.ui,
      projectRoot: sameDirectory ? turn.projectRoot : undefined,
      resolveModel: (role) => ctx.models?.resolve(role),
    };
    turn = current;
    try {
      const tier = await automaticTier();
      if (!tier) {
        if (turn === current) reset();
        return;
      }
      if (turn !== current) return;
      current.tier = tier;
      if (previous?.tier !== tier) clear();
      if (event.reason === "revive" && previous?.before && !previous.ended && sameDirectory && previous.tier === tier) {
        turn = previous;
        return;
      }

      const projectRoot = await automaticBudgetCheckout(ctx.cwd);
      if (turn !== current) return;
      if (current.projectRoot !== projectRoot) clear();
      current.projectRoot = projectRoot;
      if (!projectRoot) return;

      current.before = await checkoutSnapshot(projectRoot);
      current.baseline = await configurationBaseline(projectRoot, current.before, event, MAX_PATHS);
    } catch (error) {
      if (turn === current) publishAutomaticError(error, current.tier);
    }
  });

  async function settle(current) {
    const { projectRoot } = current;
    const tier = await automaticTier();
    if (!tier) {
      if (turn === current) reset();
      return;
    }
    if (turn !== current || tier !== current.tier) return;

    const after = await checkoutSnapshot(projectRoot);
    const paths = await changedSince(projectRoot, current.before, after);
    if (turn !== current || !paths.size) return;

    clear();
    let baseline = current.baseline;
    for (const job of [active, queued.get(projectRoot)]) {
      if (!job || job.discarded || job.projectRoot !== projectRoot) continue;
      // A newer instruction cannot authorize a comparison spanning multiple turns.
      baseline = undefined;
      for (const path of job.paths) paths.add(path);
    }
    if (active?.projectRoot === projectRoot) active.review.abort();
    queued.set(projectRoot, {
      projectRoot,
      paths,
      ui: current.ui,
      head: after.head,
      baseline,
      tier,
      resolveModel: current.resolveModel,
      review: new AbortController(),
    });
    void drain();
  }

  pi.on("agent_end", (event, ctx) => {
    if (!supportsAutomaticChecks(ctx) || event.willContinue || !turn?.before || turn.ended || turn.cwd !== ctx.cwd)
      return;
    const current = turn;
    current.ended = true;
    const task = settle(current)
      .catch((error) => {
        if (turn === current) publishAutomaticError(error, current.tier);
      })
      .finally(() => {
        if (observation === task) observation = undefined;
      });
    observation = task;
  });

  function reset() {
    turn = undefined;
    queued.clear();
    if (active) {
      active.discarded = true;
      active.review.abort();
    }
    clear();
  }

  for (const event of ["session_switch", "session_clear", "session_branch", "session_tree"]) pi.on(event, reset);
  pi.on("session_shutdown", () => {
    reset();
    shutdown.abort();
  });
}
