const PREFIX = "omp-verifier-progress ";
const RELAY = "OMP_VERIFIER_COLLECTION_PROGRESS";

export function enableCollectionMessages(env) {
  env[RELAY] = "1";
}

function send(frame) {
  process.stderr.write(`${PREFIX}${JSON.stringify(frame)}\n`);
}

export function announceCollection() {
  if (process.env[RELAY] === "1") send({ type: "collection" });
}

export function collectionRelay() {
  if (process.env[RELAY] === "1") return (lines) => send({ lines });
}

export function collectionObserver(display) {
  if (process.env[RELAY] !== "1") return display;
  return {
    start: (plan) => display?.start(plan),
    step(unit) {
      send({ type: "advance" });
      display?.step(unit);
    },
    result(result) {
      send({ type: "advance" });
      display?.result(result);
    },
    finish: () => display?.finish(),
  };
}

export function nativeMessageReceiver({ diagnostic, started, advanced, progress }) {
  return (line, size) => {
    if (!line.startsWith(PREFIX)) return diagnostic(line, size);
    let frame;
    try {
      frame = JSON.parse(line.slice(PREFIX.length));
    } catch {
      return;
    }
    if (frame?.type === "collection") return started();
    if (frame?.type === "advance") return advanced();
    const lines = frame?.lines;
    if (Array.isArray(lines) && lines.every((value) => typeof value === "string")) progress(lines);
  };
}
