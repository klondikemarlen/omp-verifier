import { createHash, randomUUID } from "node:crypto";
import { open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { privateDirectory } from "#root/bin/runtime/private-directory.mjs";
import { withStorageLock } from "#root/bin/runtime/storage-lock.mjs";

async function publish(path, contents) {
  try {
    if ((await readFile(path)).equals(contents)) return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { flag: "wx", mode: 0o700 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function installLauncher(launcher) {
  const runtime = new URL("../bin/runtime/", import.meta.url);
  const modules = (await readdir(runtime)).filter((name) => name.endsWith(".mjs")).sort();
  const sources = await Promise.all(modules.map((name) => readFile(new URL(name, runtime))));
  const digest = createHash("sha256");
  for (const [index, source] of sources.entries()) {
    digest.update(`${modules[index]}:${source.length}:`).update(source);
  }
  const graph = digest.digest("hex");
  const graphs = join(dirname(launcher), "launchers");
  await privateDirectory(graphs);
  await withStorageLock(await open(graphs, "r"), async () => {
    const directory = join(graphs, graph);
    await privateDirectory(directory);
    for (const [index, source] of sources.entries()) {
      await publish(join(directory, modules[index]), source);
    }
    await publish(join(graphs, "current"), Buffer.from(graph));
    await publish(launcher, await readFile(new URL("../bin/launcher.mjs", import.meta.url)));
    for (const name of await readdir(graphs)) {
      if (name !== graph && /^[a-f0-9]{64}$/.test(name)) {
        await rm(join(graphs, name), { recursive: true });
      }
    }
  });
}
