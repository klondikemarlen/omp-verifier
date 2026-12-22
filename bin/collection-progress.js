import { styleText, stripVTControlCharacters } from "node:util";

export const COLLECTION_PROGRESS_PREFIX = "omp-verifier-progress ";

function oneLine(value) {
  return stripVTControlCharacters(value).replace(/\p{Cc}/gu, " ");
}

function terminalProgress() {
  const { stderr } = process;
  let drawn = false;

  function clear() {
    if (!drawn) return;

    stderr.write("\r\u001b[2K");
    drawn = false;
  }

  function update(active) {
    clear();
    const width = Math.max(1, (stderr.columns || 80) - 1);
    let line = active;
    if (line.length > width) line = `${line.slice(0, width - 1)}…`;
    stderr.write(line);
    drawn = true;
  }

  function persist(line) {
    clear();
    stderr.write(`${line}\n`);
  }

  return { update, persist, clear };
}

export function collectionProgress() {
  const relay = process.env.OMP_VERIFIER_COLLECTION_PROGRESS === "1";
  const tty = process.stdout.isTTY && process.stderr.isTTY && process.env.TERM !== "dumb";
  if (!relay && !tty) return undefined;

  const terminal = tty && !relay ? terminalProgress() : undefined;
  let heading;
  let workload;
  let active;
  let started;
  let timer;
  let completed = 0;
  let total;
  let latestIssue;

  function publish(lines) {
    process.stderr.write(`${COLLECTION_PROGRESS_PREFIX}${JSON.stringify(lines)}\n`);
  }

  function update() {
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    const line = `${completed}/${total} · ${seconds}s · ${active}`;
    if (terminal) {
      terminal.update(line);
    } else if (latestIssue) {
      publish([heading, workload, line, latestIssue]);
    } else {
      publish([heading, workload, line]);
    }
  }

  function start({ target, tracked, units, reviews, model }) {
    total = units;
    heading = `RUN Verifier · ${oneLine(target)} · ${tracked} tracked files`;
    workload = `Planned checks: ${units} · Semantic reviews: ${reviews}`;
    if (reviews && model) workload += ` · ${oneLine(model)}`;
    else if (reviews) workload += " · prepare only";
    active = "Preparing checks";
    started = performance.now();
    terminal?.persist(`${heading}\n${workload}`);
    update();
    timer = setInterval(update, 1000);
    timer.unref();
  }

  function step({ label, path, index }) {
    active = `❯ ${index}. ${oneLine(label)}`;
    if (path) active += ` · ${oneLine(path)}`;
    update();
  }

  function result(result) {
    completed++;
    if (result.status === "FAIL" || result.status === "BLOCKED") {
      const path = result.collection?.paths?.[0];
      let scope = "";
      if (path && result.collection.paths.length === 1) scope = ` · ${oneLine(path)}`;
      const statusColor = result.status === "FAIL" ? "red" : "yellow";
      let status = result.status;
      if (terminal && !process.env.NO_COLOR) status = styleText(statusColor, status, { stream: process.stderr });
      const [summary] = result.summary.split(/\r?\n/, 1);
      latestIssue = `${status} ${oneLine(result.id)}${scope} — ${oneLine(summary)}`;
      terminal?.persist(latestIssue);
    }
    update();
  }

  function finish() {
    clearInterval(timer);
    if (terminal) terminal.clear();
    else if (started !== undefined) publish([]);
  }

  return { start, step, result, finish };
}
