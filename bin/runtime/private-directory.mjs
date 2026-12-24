import { lstat, mkdir } from "node:fs/promises";

export async function privateDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error(`Runtime directory must be private and owned by the current user: ${path}`);
  }
}
