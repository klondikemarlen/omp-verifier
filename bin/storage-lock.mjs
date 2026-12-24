import { spawn } from "node:child_process";

// Linux flock binds the lock to the open file description, including across
// the child exit. Closing it releases the lock even after a launcher crash.
export async function acquireFileLease(handle, waitMs = 0) {
  const lock = spawn("flock", ["--exclusive", "--wait", String(waitMs / 1000), "3"], {
    stdio: ["ignore", "ignore", "ignore", handle.fd],
  });
  const status = await new Promise((accept, reject) => {
    lock.once("error", reject);
    lock.once("exit", accept);
  });
  if (status === 1) return false;
  if (status !== 0) throw new Error("Could not acquire the verifier file lease; check the installed flock command");
  return true;
}

export async function withStorageLock(handle, action, onBusy) {
  try {
    if (!(await acquireFileLease(handle, onBusy ? 0 : 15_000))) {
      if (onBusy) return onBusy();
      throw new Error("Storage lock unavailable; finish the owning operation");
    }
    return await action();
  } finally {
    await handle.close();
  }
}
