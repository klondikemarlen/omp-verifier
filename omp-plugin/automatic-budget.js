import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

import { runAutomaticModelReview } from "#root/omp-plugin/automatic-model-review.js";
import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { formatAutomaticEditReport } from "#root/omp-plugin/reporters.js";
import { captureVerificationFreshness, revalidateVerificationResult } from "#root/omp-plugin/verification-freshness.js";
import { readVerifierMode } from "#root/omp-plugin/verifier-mode.js";
import { runAutomaticEditChecks } from "#root/omp-plugin/verifications.js";
import { runtimePaths } from "#root/omp-plugin/runtime-generations.js";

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

  async function automaticTier() {
    const { automaticTier } = await readVerifierMode(agentDir);
    return automaticTier;
  }

  async function drain() {
    if (active || shutdown.signal.aborted) return;
    for (const [projectRoot, job] of queued) {
      queued.delete(projectRoot);
      active = job;
      const { paths, ui, head, review, resolveModel } = job;
      const outdated = () =>
        job.discarded ||
        review.signal.aborted ||
        shutdown.signal.aborted ||
        queued.has(projectRoot) ||
        turn?.projectRoot !== projectRoot;
      try {
        if (paths.size > MAX_PATHS) throw new Error(`Automatic checks are limited to ${MAX_PATHS} changed paths.`);
        const changedPaths = [...paths];
        const scope = { repositoryRoot: projectRoot, changedPaths };
        const freshness = await captureVerificationFreshness(scope);
        const { automaticTier: tier, modelReview } = await readVerifierMode(agentDir);
        if (!tier) {
          if (turn?.projectRoot === projectRoot) clear();
          continue;
        }
        if (job.discarded || queued.has(projectRoot) || shutdown.signal.aborted) continue;

        if (turn?.projectRoot === projectRoot) display(ui, ["RUN Verifier · checking changed files…"]);
        const started = performance.now();
        const packageDirectory = runtimePaths(agentDir).packageDirectory;
        const results = await runAutomaticEditChecks(projectRoot, changedPaths, {
          tier,
          packageDirectory,
          signal: shutdown.signal,
        });
        const observed = { scope, freshness };
        async function canPublish(requireModel = false) {
          if (outdated()) return false;
          const [current, revision, mode] = await Promise.all([
            revalidateVerificationResult(observed),
            currentHead(projectRoot),
            readVerifierMode(agentDir),
          ]);
          return (
            !outdated() &&
            mode.automaticTier === tier &&
            current === observed &&
            revision === head &&
            (!requireModel || mode.modelReview)
          );
        }

        const report = () =>
          formatAutomaticEditReport(results, {
            tier,
            durationMs: Math.round(performance.now() - started),
            theme: ui.theme,
          });
        if (!(await canPublish())) {
          if (!outdated()) clear();
          continue;
        }
        const deterministic = report();
        if (deterministic) display(ui, deterministic);
        else clear();
        if (!modelReview || tier !== "balanced") continue;
        const finding = await runAutomaticModelReview({
          repositoryRoot: projectRoot,
          changedPaths,
          packageDirectory,
          signal: review.signal,
          resolveModel: async () => ((await canPublish(true)) ? resolveModel() : undefined),
          onStart: (label) => {
            if (!outdated()) display(ui, [`RUN Verifier · reviewing ${label}…`, ...(deterministic ?? [])]);
          },
        });
        if (!(await canPublish(true))) {
          if (!outdated()) clear();
          continue;
        }
        if (!finding) continue;
        results.push(finding);
        const combined = report();
        if (combined) display(ui, combined);
        else clear();
      } catch (error) {
        if (!outdated()) {
          display(ui, [`BLOCKED automatic verification: ${error.message.split("\n")[0]}`]);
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
      resolveModel: () => ctx.models?.resolve("@smol"),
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
    } catch (error) {
      if (turn === current) display(ctx.ui, [`BLOCKED automatic verification: ${error.message.split("\n")[0]}`]);
    }
  });

  async function settle(current) {
    const { projectRoot } = current;
    if (!(await automaticTier())) {
      if (turn === current) reset();
      return;
    }
    if (turn !== current) return;
    const after = await checkoutSnapshot(projectRoot);
    const paths = await changedSince(projectRoot, current.before, after);
    if (turn !== current || !paths.size) return;

    clear();
    for (const job of [active, queued.get(projectRoot)]) {
      if (!job || job.discarded || job.projectRoot !== projectRoot) continue;
      for (const path of job.paths) paths.add(path);
    }
    if (active?.projectRoot === projectRoot) active.review.abort();
    queued.set(projectRoot, {
      projectRoot,
      paths,
      ui: current.ui,
      head: after.head,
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
        if (turn === current) display(current.ui, [`BLOCKED automatic verification: ${error.message.split("\n")[0]}`]);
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
