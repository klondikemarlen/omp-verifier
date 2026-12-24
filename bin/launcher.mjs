#!/usr/bin/env node
import { readFile } from "node:fs/promises";

async function currentGraph() {
  const graph = await readFile(new URL("./launchers/current", import.meta.url), "utf8");
  if (!/^[a-f0-9]{64}$/.test(graph)) throw new Error("Invalid verifier launcher identity");
  return graph;
}

async function loadRuntime() {
  let graph = await currentGraph();
  for (;;) {
    try {
      return await import(`./launchers/${graph}/omp-verifier-runtime.mjs`);
    } catch (error) {
      // Installation can retire this graph while Node is resolving imports.
      // Only restart module loading, never a command that has already started.
      if (error.code !== "ERR_MODULE_NOT_FOUND" && error.code !== "ENOENT") throw error;
      const next = await currentGraph();
      if (next === graph) throw error;
      graph = next;
    }
  }
}

const runtime = await loadRuntime();
await runtime.launch(import.meta.url);
