import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";

import { createRequestIntent, openRequestWaiverAuthority, readRequestIntent } from "#root/omp-plugin/request-intent.js";

async function requestFixture(t, prompt, sessionId = randomUUID()) {
  const intent = await createRequestIntent({ sessionId, prompt });
  t.after(() => rm(dirname(intent.path), { recursive: true, force: true }));
  return { intent, sessionId };
}

const prefixCases = [
  ["Verifier work level: quick tweak\nRename this variable.", "quick-tweak"],
  ["Verifier work level: normal\nRepair this bug.", "normal"],
  ["Verifier work level: rearchitecture\nChange these boundaries.", "rearchitecture"],
  ["Verifier work level: quick tweak\r\nRename this variable.", "quick-tweak"],
  ["Just a quick tweak, please.", "normal"],
  ["\nVerifier work level: quick tweak", "normal"],
  ["Instructions\nVerifier work level: quick tweak", "normal"],
  [" Verifier work level: quick tweak", "normal"],
  ["verifier work level: quick tweak", "normal"],
];
for (const [prompt, expected] of prefixCases) {
  test(`when the prompt is ${JSON.stringify(prompt)}, exact first-line parsing selects ${expected}`, async (t) => {
    // Arrange
    const { intent } = await requestFixture(t, prompt);

    // Act
    const restored = await readRequestIntent(intent.handle);

    // Assert
    assert.equal(restored.level, expected);
    assert.equal(restored.requestId, intent.requestId);
    assert.equal(restored.handle, intent.handle);
    assert.match(restored.handle, /^[0-9a-f]{32}\.[0-9a-f-]{36}$/);
  });
}

for (const declaration of [
  "Verifier work level: tiny",
  "Verifier work level: quick tweak ",
  "Verifier work level:quick tweak",
]) {
  test(`when an explicit prefix is unknown (${declaration}), normal retains a diagnostic without exemption`, async (t) => {
    // Arrange
    const { intent } = await requestFixture(t, declaration);

    // Act
    const restored = await readRequestIntent(intent.handle);

    // Assert
    assert.equal(restored.level, "normal");
    assert.match(restored.diagnostic, /Unknown explicit.*no exemption/);
  });
}

test("when a queued batch contains multiple declarations, normal replaces the ambiguous selection", async (t) => {
  // Arrange
  const { intent } = await requestFixture(
    t,
    "Verifier work level: quick tweak\nFirst task.\n\nVerifier work level: rearchitecture\nSecond task.",
  );

  // Act
  const restored = await readRequestIntent(intent.handle);

  // Assert
  assert.equal(restored.level, "normal");
  assert.match(restored.diagnostic, /Multiple.*ambiguous/);
});

test("when another actual prompt arrives, the prior instance expires and storage remains bounded", async (t) => {
  // Arrange
  const { intent: first, sessionId } = await requestFixture(t, "Verifier work level: quick tweak");

  // Act
  const second = await createRequestIntent({ sessionId, prompt: "Make another change." });
  const files = await readdir(dirname(second.path));

  // Assert
  assert.equal(second.level, "normal");
  assert.notEqual(second.requestId, first.requestId);
  assert.deepEqual(files.sort(), ["current.json", `${second.requestId}.json`].sort());
  await assert.rejects(readRequestIntent(first.handle), /ENOENT|superseded/);
  assert.deepEqual(await readRequestIntent(second.handle), second);
});

test("when identical text is submitted again, it still creates a fresh request instance", async (t) => {
  // Arrange
  const prompt = "Verifier work level: quick tweak\nSame change.";
  const { intent: first, sessionId } = await requestFixture(t, prompt);

  // Act
  const second = await createRequestIntent({ sessionId, prompt });

  // Assert
  assert.notEqual(first.handle, second.handle);
  assert.notEqual(first.requestId, second.requestId);
  await assert.rejects(readRequestIntent(first.handle));
  assert.equal((await readRequestIntent(second.handle)).level, "quick-tweak");
});

test("when another session receives a prompt, its intent cannot supersede this session", async (t) => {
  // Arrange
  const { intent: first } = await requestFixture(t, "Verifier work level: quick tweak");

  // Act
  const { intent: other } = await requestFixture(t, "Verifier work level: rearchitecture");

  // Assert
  assert.equal((await readRequestIntent(first.handle)).level, "quick-tweak");
  assert.equal((await readRequestIntent(other.handle)).level, "rearchitecture");
  await assert.rejects(readRequestIntent(`${first.handle.split(".")[0]}.${other.requestId}`));
});

test("when request intent is stored, files are private and contain a prompt hash but no raw prompt", async (t) => {
  // Arrange
  const prompt = "Verifier work level: quick tweak\nPRIVATE request body never stored.";
  const { intent } = await requestFixture(t, prompt);

  // Act
  const recordText = await readFile(intent.path, "utf8");
  const currentText = await readFile(join(dirname(intent.path), "current.json"), "utf8");
  const record = JSON.parse(recordText);

  // Assert
  assert.match(record.promptHash, /^[0-9a-f]{64}$/);
  assert.equal(recordText.includes("PRIVATE"), false);
  assert.equal(currentText.includes("PRIVATE"), false);
  assert.equal((await stat(dirname(intent.path))).mode & 0o077, 0);
  assert.equal((await stat(intent.path)).mode & 0o777, 0o400);
  assert.equal((await stat(join(dirname(intent.path), "current.json"))).mode & 0o077, 0);
});

test("when a request record changes, the current-record digest rejects it", async (t) => {
  // Arrange
  const { intent } = await requestFixture(t, "Normal request.");
  const record = JSON.parse(await readFile(intent.path, "utf8"));

  // Act
  await chmod(intent.path, 0o600);
  await writeFile(intent.path, JSON.stringify({ ...record, level: "quick-tweak" }));

  // Assert
  await assert.rejects(readRequestIntent(intent.handle), /changed, invalid, or superseded/);
});

test("when an arbitrary path or symlink is supplied, no request exemption is accepted", async (t) => {
  // Arrange
  const { intent } = await requestFixture(t, "Verifier work level: quick tweak");
  const target = join(dirname(intent.path), "outside.json");

  // Act
  await writeFile(target, await readFile(intent.path), { mode: 0o600 });
  await rm(intent.path);
  await symlink(target, intent.path);

  // Assert
  await assert.rejects(readRequestIntent(target), /invalid request intent handle/);
  await assert.rejects(readRequestIntent(intent.path), /invalid request intent handle/);
  await assert.rejects(readRequestIntent(intent.handle), /privately owned/);
  await assert.rejects(readRequestIntent("../outside.json"), /invalid request intent handle/);
});

test("when session identity is missing, direct creation refuses an unbound intent", async () => {
  // Arrange
  const prompt = "Verifier work level: quick tweak";

  // Act
  const missingIdentity = createRequestIntent({ prompt });
  const emptyIdentity = createRequestIntent({ sessionId: "", prompt });

  // Assert
  await assert.rejects(missingIdentity, /session identity/);
  await assert.rejects(emptyIdentity, /session identity/);
});

test("when the persisted current pointer changes, a formerly valid handle is rejected", async (t) => {
  // Arrange
  const { intent } = await requestFixture(t, "Verifier work level: quick tweak");
  const currentPath = join(dirname(intent.path), "current.json");
  const current = JSON.parse(await readFile(currentPath, "utf8"));

  // Act
  await writeFile(currentPath, JSON.stringify({ ...current, requestId: randomUUID() }));

  // Assert
  await assert.rejects(readRequestIntent(intent.handle));
});

test("when a persisted waiver is not an exact selector, reading rejects it even with a matching digest", async (t) => {
  // Arrange
  const { intent } = await requestFixture(t, "Normal request.");
  const authority = await openRequestWaiverAuthority();
  t.after(authority.close);
  const record = JSON.parse(await readFile(intent.path, "utf8"));
  record.waiver = "verifier:resource-closeout\n";
  record.waiverAuthorityId = authority.id;
  const text = JSON.stringify(record);
  const currentPath = join(dirname(intent.path), "current.json");
  const pointer = JSON.parse(await readFile(currentPath, "utf8"));
  pointer.sha256 = createHash("sha256").update(text).digest("hex");
  await chmod(intent.path, 0o600);
  await writeFile(intent.path, text);
  await writeFile(currentPath, JSON.stringify(pointer));

  // Act
  const reading = readRequestIntent(intent.handle);

  // Assert
  await assert.rejects(reading, /changed, invalid, or superseded/);
});

test("when creating a request with a wildcard waiver, storage refuses the waiver", async () => {
  // Arrange
  const request = {
    sessionId: randomUUID(),
    prompt: "Normal request.",
    waiver: "*",
  };

  // Act
  const creation = createRequestIntent(request);

  // Assert
  await assert.rejects(creation, /exact Verifier gate selector/);
});

test("when creating a request with no authority, storage refuses the waiver", async () => {
  // Arrange
  const request = {
    sessionId: randomUUID(),
    prompt: "Normal request.",
    waiver: "verification",
  };

  // Act
  const creation = createRequestIntent(request);

  // Assert
  await assert.rejects(creation, /requires a session authority/);
});

test("when the host dies unexpectedly, the persisted handle no longer authorizes a waiver", async (t) => {
  // Arrange
  const intentModule = new URL("../omp-plugin/request-intent.js", import.meta.url);
  const script = `
    import { createRequestIntent, openRequestWaiverAuthority } from ${JSON.stringify(intentModule.href)};
    const authority = await openRequestWaiverAuthority();
    const intent = await createRequestIntent({
      sessionId: ${JSON.stringify(randomUUID())},
      prompt: "Continue cleanup.",
      waiver: "verifier:resource-closeout",
      waiverAuthorityId: authority.id,
    });
    process.stdout.write(JSON.stringify({
      handle: intent.handle,
      path: intent.path,
      authorityId: authority.id,
    }));
    process.stdin.resume();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script]);
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  const [data] = await Promise.race([
    once(child.stdout, "data"),
    exited.then(([code]) => {
      throw new Error(`Waiver fixture process exited before showing its handle (status ${code}).`);
    }),
  ]);
  const { handle, path, authorityId } = JSON.parse(data);
  const requestDirectory = dirname(path);
  t.after(async () => {
    await rm(requestDirectory, {
      recursive: true,
      force: true,
    });
    await rm(join(dirname(requestDirectory), `${authorityId}.sock`), {
      force: true,
    });
  });

  // Act
  const liveIntent = await readRequestIntent(handle);
  child.kill("SIGKILL");
  await exited;
  const expiredIntent = await readRequestIntent(handle);

  // Assert
  assert.equal(liveIntent.waiver, "verifier:resource-closeout");
  assert.equal(Object.hasOwn(expiredIntent, "waiver"), false);
});
