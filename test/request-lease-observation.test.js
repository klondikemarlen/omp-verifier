import assert from "node:assert/strict";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { hasActiveRequestLease, tryClaimRequestLease } from "#root/omp-plugin/file-lease.js";

test("a live process with a different request or an unlocked descriptor does not establish pickup", async t => {
  const directory = await mkdtemp(join(tmpdir(), "verifier-request-lease-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const request = join(directory, "first");
  const otherRequest = join(directory, "second");
  await writeFile(request, "");
  await writeFile(otherRequest, "");
  const lease = await tryClaimRequestLease(request);
  const owner = { ownerPid: process.pid, leaseFd: lease.fd };
  try {
    assert.equal(await hasActiveRequestLease(otherRequest, owner), false);
    assert.equal(await hasActiveRequestLease(request, owner), process.platform === "linux");
  } finally {
    await lease.close();
  }

  const unlocked = await open(request, "r");
  try {
    assert.equal(await hasActiveRequestLease(request, { ...owner, leaseFd: unlocked.fd }), false);
  } finally {
    await unlocked.close();
  }
  assert.equal(await hasActiveRequestLease(request, owner), false);
});
