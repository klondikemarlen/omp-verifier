import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function gitOptions(cwd) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return {
    cwd,
    env: { ...inherited, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    timeout: 20_000,
  };
}

export async function checkoutRoot(cwd) {
  const { stdout, stderr } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
    ...gitOptions(cwd),
    encoding: "buffer",
  });
  if (stderr.length) throw new Error(`Git checkout: ${stderr.toString("utf8").trim()}`);
  const path = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  return realpath(path.replace(/\n$/, ""));
}
