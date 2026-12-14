import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import { deliveryGit, gitFields } from "#root/omp-plugin/delivery-git.js";
import { formatVerificationResults } from "#root/omp-plugin/reporters.js";
import { captureVerificationFreshness, revalidateVerificationResult } from "#root/omp-plugin/verification-freshness.js";
import { runAutomaticBudgetChecks } from "#root/omp-plugin/verifications.js";

const WIDGET = "verifier:automatic";
const MAX_PATHS = 256;

async function currentHead(root) {
  return (await deliveryGit(root, ["rev-parse", "--revs-only", "HEAD"])).trim();
}

async function checkoutSnapshot(root) {
  const [head, status] = await Promise.all([
    currentHead(root),
    deliveryGit(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]),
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

function findingLines(results) {
  return results.flatMap((result) => {
    const report = result.lintVerdicts
      ? `${result.status} ${result.id}\n${result.lintVerdicts}`
      : formatVerificationResults([result]);

    return report.split("\n", 6).map((line) => line.slice(0, 240));
  });
}

export async function automaticBudgetCheckout(cwd, projectRoots) {
  const possible = projectRoots.some((root) => {
    const path = relative(root, cwd);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
  });
  if (!possible) return undefined;

  const root = await deliveryGit(cwd, ["rev-parse", "--show-toplevel"]);
  const canonical = await realpath(root.trimEnd());
  return projectRoots.includes(canonical) ? canonical : undefined;
}

export function registerAutomaticBudget(pi, projectRoots) {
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

  async function drain() {
    if (active || shutdown.signal.aborted) return;
    for (const [projectRoot, job] of queued) {
      queued.delete(projectRoot);
      active = job;
      const { paths, ui, head } = job;
      try {
        if (paths.size > MAX_PATHS) throw new Error(`Automatic checks are limited to ${MAX_PATHS} changed paths.`);
        const changedPaths = [...paths];
        const scope = { repositoryRoot: projectRoot, changedPaths };
        const freshness = await captureVerificationFreshness(scope);
        if (job.discarded || queued.has(projectRoot)) continue;

        if (turn?.projectRoot === projectRoot) display(ui, ["Automatic checks: checking formatting and lint…"]);
        const results = await runAutomaticBudgetChecks(projectRoot, changedPaths, shutdown.signal);
        if (job.discarded || shutdown.signal.aborted || queued.has(projectRoot) || turn?.projectRoot !== projectRoot)
          continue;
        const observed = { scope, freshness };
        const [current, currentRevision] = await Promise.all([
          revalidateVerificationResult(observed),
          currentHead(projectRoot),
        ]);
        if (job.discarded || shutdown.signal.aborted || queued.has(projectRoot) || turn?.projectRoot !== projectRoot)
          continue;
        if (!results.length || current !== observed || currentRevision !== head) {
          clear();
          continue;
        }

        display(ui, [
          ...findingLines(results),
          "Formatting and lint only; project requirements and semantic checks were not assessed.",
        ]);
      } catch (error) {
        if (
          !job.discarded &&
          !shutdown.signal.aborted &&
          !queued.has(projectRoot) &&
          turn?.projectRoot === projectRoot
        ) {
          display(ui, [`BLOCKED automatic verification: ${error.message.split("\n")[0]}`]);
        }
      } finally {
        active = undefined;
      }
    }
  }

  pi.on("before_agent_start", async (event, ctx) => {
    if (ctx.agent?.kind === "sub" || !["tui", "rpc"].includes(ctx.mode) || shutdown.signal.aborted) return;
    if (observation) await observation;
    if (event.reason === "revive" && turn?.before && !turn.ended && turn.cwd === ctx.cwd) return;

    const sameDirectory = turn?.cwd === ctx.cwd;
    if (!sameDirectory) clear();
    const current = { cwd: ctx.cwd, ui: ctx.ui, projectRoot: sameDirectory ? turn.projectRoot : undefined };
    turn = current;
    try {
      const projectRoot = await automaticBudgetCheckout(ctx.cwd, projectRoots);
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
    const after = await checkoutSnapshot(projectRoot);
    const paths = await changedSince(projectRoot, current.before, after);
    if (turn !== current || !paths.size) return;

    clear();
    for (const job of [active, queued.get(projectRoot)]) {
      if (!job || job.discarded || job.projectRoot !== projectRoot) continue;
      for (const path of job.paths) paths.add(path);
    }
    queued.set(projectRoot, { projectRoot, paths, ui: current.ui, head: after.head });
    void drain();
  }

  pi.on("agent_end", (event, ctx) => {
    if (ctx.agent?.kind === "sub" || event.willContinue || !turn?.before || turn.ended || turn.cwd !== ctx.cwd) return;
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
    if (active) active.discarded = true;
    clear();
  }

  for (const event of ["session_switch", "session_clear", "session_branch", "session_tree"]) pi.on(event, reset);
  pi.on("session_shutdown", () => {
    reset();
    shutdown.abort();
  });
}
