import { spawn } from "node:child_process";

// Linux flock binds the lock to the open file description, including across
// the child exit. Closing it releases the lock even after a launcher crash.
export async function withStorageLock(handle, action, onBusy) {
  try {
    const lock = spawn("flock", ["--exclusive", "--wait", onBusy ? "0" : "15", "3"], {
      stdio: ["ignore", "ignore", "ignore", handle.fd],
    });
    const status = await new Promise((accept, reject) => {
      lock.once("error", reject);
      lock.once("exit", accept);
    });
    if (status === 1 && onBusy) return onBusy();
    if (status !== 0) throw new Error("Storage lock unavailable; install flock or finish the owning operation");
    return await action();
  } finally {
    await handle.close();
  }
}
