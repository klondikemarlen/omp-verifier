import { acquireFileLease } from "#root/bin/runtime/storage-lock.mjs";
import { constants } from "node:fs";
import { link, lstat, open, readFile, stat, unlink } from "node:fs/promises";

// The saved request is immutable. Lock its inode without leaving another marker to clean up.
export async function tryClaimRequestLease(requestPath) {
  let handle;
  try {
    handle = await open(requestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    throw new Error(`semantic request file is unavailable: ${error.message}`, { cause: error });
  }

  try {
    if (await acquireFileLease(handle)) {
      return handle;
    }
  } catch (error) {
    await handle.close();
    throw error;
  }

  await handle.close();
  return null;
}

// Observe without taking even a shared lock: a concurrent assessor must remain free to claim it.
export async function hasActiveRequestLease(requestPath, owner) {
  if (
    process.platform !== "linux" ||
    !Number.isSafeInteger(owner?.ownerPid) ||
    owner.ownerPid < 1 ||
    !Number.isSafeInteger(owner.leaseFd) ||
    owner.leaseFd < 0
  )
    return false;

  const proc = `/proc/${owner.ownerPid}`;
  try {
    const [request, held, info] = await Promise.all([
      lstat(requestPath, { bigint: true }),
      stat(`${proc}/fd/${owner.leaseFd}`, { bigint: true }),
      readFile(`${proc}/fdinfo/${owner.leaseFd}`, "utf8"),
    ]);
    if (!request.isFile() || request.dev !== held.dev || request.ino !== held.ino) return false;

    const lock = /^lock:\s+\d+: FLOCK\s+ADVISORY\s+WRITE\s+-?\d+\s+[\da-f]+:[\da-f]+:(\d+) 0 EOF$/m.exec(info);
    return lock?.[1] === request.ino.toString();
  } catch {
    // An exited owner, restricted procfs, or closed descriptor leaves pickup unconfirmed.
    return false;
  }
}

// Older coordinators use an exclusive-create marker at path. Claim that same
// name without stealing a legacy lock. Only our own inode can be reclaimed.
export async function claimOperationLock(path, waitMs, busyMessage) {
  const stablePath = `${path}.lease`;
  const handle = await open(stablePath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    if (!(await acquireFileLease(handle, waitMs))) {
      throw new Error(busyMessage);
    }

    try {
      await link(stablePath, path);
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }

      const marker = await lstat(path, {
        bigint: true,
      });
      const held = await handle.stat({
        bigint: true,
      });
      if (marker.dev !== held.dev || marker.ino !== held.ino) {
        throw new Error(busyMessage, {
          cause: error,
        });
      }
    }
    return async () => {
      try {
        await unlink(path);
      } finally {
        await handle.close();
      }
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
