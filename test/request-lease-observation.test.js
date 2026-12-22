import assert from "node:assert/strict";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hasActiveRequestLease, tryClaimRequestLease } from "#root/omp-plugin/file-lease.js";

test("when a process is alive, only its active lease for the exact request establishes pickup on Linux", async (t) => {
  // Arrange
  const directory = await mkdtemp(join(tmpdir(), "verifier-request-lease-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const request = join(directory, "first");
  const otherRequest = join(directory, "second");
  await writeFile(request, "");
  await writeFile(otherRequest, "");
  const lease = await tryClaimRequestLease(request);
  const owner = { ownerPid: process.pid, leaseFd: lease.fd };

  // Act and Assert
  try {
    assert.equal(await hasActiveRequestLease(otherRequest, owner), false);
    assert.equal(await hasActiveRequestLease(request, owner), process.platform === "linux");
  } finally {
    await lease.close();
  }

  // Arrange
  const unlocked = await open(request, "r");

  // Act and Assert
  try {
    assert.equal(await hasActiveRequestLease(request, { ...owner, leaseFd: unlocked.fd }), false);
  } finally {
    await unlocked.close();
  }

  // Act and Assert
  assert.equal(await hasActiveRequestLease(request, owner), false);
});
