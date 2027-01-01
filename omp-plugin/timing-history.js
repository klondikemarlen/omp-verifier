import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, openSync, watch } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { projectScopedFinding } from "#root/omp-plugin/verification-progress.js";

// Legacy run snapshots retain their workspace and global caps.
const MAX_WORKSPACE_RECORDS = 50;
const MAX_SECTION_RECORDS = 500;
const MAX_ASSESSMENTS = 500;
const TIMESTAMP_WIDTH = 16;
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const UUID_PATTERN = new RegExp(`^${UUID}$`);
const WORKSPACE_RECORD_NAME = new RegExp(`^\\d{${TIMESTAMP_WIDTH}}-${UUID}-([0-9a-f]{64})\\.json$`);
const PROGRESS_RECORD_NAME = new RegExp(`^\\d{${TIMESTAMP_WIDTH}}-${UUID}-[0-9a-f]{64}\\.json\\.progress$`);
// Escaping the bounded freshness paths in JSON can expand the descriptor.
const MAX_PROGRESS_BYTES = 640 * 1024;
const ORPHAN_PROGRESS_AGE_MS = 60_000;
const ASSESSMENT_NAME = new RegExp(`^\\d{${TIMESTAMP_WIDTH}}-(${UUID})\\.json$`);
// Retained snapshots from older coordinators still use "verify".
const COMMANDS = new Set(["run", "automatic", "handoff check", "lint", "verify"]);
const TERMINAL_STATUSES = new Set(["PASS", "FAIL", "BLOCKED", "ERROR"]);
const CHECK_STATUSES = new Set([...TERMINAL_STATUSES, "STARTED", "PENDING", "SUPPRESSED", "SUPERSEDED", "N/A"]);
const CHECK_ID = /^[a-z0-9][a-z0-9-]*:[a-z0-9][a-z0-9-]*$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const RULE_ATTEMPT_SECTION = "rule-attempts";
const RULE_ATTEMPT_DATABASE = "rule-attempts.sqlite";
const SQLITE_SIDECAR_SUFFIXES = ["-journal", "-wal", "-shm"];
const DAY_MS = 24 * 60 * 60 * 1000;
const RULE_ATTEMPT_RETENTION_MS = 90 * DAY_MS;
const RULE_ATTEMPT_BUSY_TIMEOUT_MS = 50;

const RULE_ATTEMPT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS rule_attempts (
    workspace_key TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    attempt_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    check_id TEXT NOT NULL,
    duration_ms REAL NOT NULL,
    status TEXT NOT NULL,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cache_read_tokens INTEGER,
    cache_write_tokens INTEGER,
    PRIMARY KEY (workspace_key, started_at, attempt_id)
  ) STRICT, WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS rule_attempts_by_start ON rule_attempts (started_at);

  CREATE TABLE IF NOT EXISTS rule_attempt_maintenance (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_pruned_day INTEGER NOT NULL
  ) STRICT;
`;

export const RULE_ATTEMPT_STATUSES = Object.freeze(["PASS", "FAIL", "BLOCKED", "SUPERSEDED", "ERROR"]);

function isUuid(value) {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function isTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isDuration(value) {
  return value === null || (Number.isFinite(value) && value >= 0);
}

function projectCheck({ id, status, durationMs, requestId, startedAt, timeoutMs, timedOut, finalReview }) {
  if (!CHECK_STATUSES.has(status) || !isDuration(durationMs)) {
    throw new Error("Invalid verifier timing check");
  }
  if (startedAt !== undefined && !isTimestamp(startedAt)) {
    throw new Error("Invalid verifier check start");
  }
  if (status === "STARTED" && (startedAt === undefined || durationMs !== null)) {
    throw new Error("A verifier check start cannot include a completed duration");
  }
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || startedAt === undefined)) {
    throw new Error("Invalid verifier check timeout budget");
  }
  const canReportTimeout =
    (status === "ERROR" || status === "BLOCKED" || status === "FAIL") && timeoutMs !== undefined && durationMs !== null;
  if (timedOut !== undefined && (timedOut !== true || !canReportTimeout)) {
    throw new Error("Invalid verifier check timeout observation");
  }

  let checkId = "unidentified";
  if (typeof id === "string" && id.length <= 200 && CHECK_ID.test(id)) {
    checkId = id;
  }

  const check = {
    id: checkId,
    status,
    durationMs,
  };
  if (startedAt !== undefined) {
    check.startedAt = startedAt;
  }
  if (timeoutMs !== undefined) {
    check.timeoutMs = timeoutMs;
  }
  if (timedOut === true) {
    check.timedOut = true;
  }
  if (status === "PENDING" && isUuid(requestId)) {
    check.requestId = requestId;
  }
  if (checkId === "verifier:final-review" && (status === "BLOCKED" || status === "ERROR") && finalReview) {
    const { headCommit, baseCommit, comparisonCommit } = finalReview;
    if (
      [headCommit, baseCommit, comparisonCommit].every(
        (commit) => typeof commit === "string" && COMMIT_PATTERN.test(commit),
      )
    ) {
      check.finalReview = { headCommit, baseCommit, comparisonCommit };
    }
  }
  return check;
}

function projectRun({
  id,
  command,
  startedAt,
  coordinatorMs,
  checks,
  generation,
  cancelledAfterMs,
  cancellationSignal,
}) {
  if (
    !isUuid(id) ||
    !COMMANDS.has(command) ||
    !isTimestamp(startedAt) ||
    !isDuration(coordinatorMs) ||
    !Array.isArray(checks) ||
    (generation !== null && !isUuid(generation))
  ) {
    throw new Error("Invalid verifier timing run");
  }

  const hasCancellation = cancelledAfterMs !== undefined || cancellationSignal !== undefined;
  if (
    hasCancellation &&
    (coordinatorMs !== null ||
      !Number.isSafeInteger(cancelledAfterMs) ||
      cancelledAfterMs < 0 ||
      (cancellationSignal !== "SIGINT" && cancellationSignal !== "SIGTERM"))
  ) {
    throw new Error("Invalid verifier timing cancellation");
  }

  const projectedChecks = checks.map(projectCheck);
  if (coordinatorMs !== null && projectedChecks.some((check) => check.status === "STARTED")) {
    throw new Error("A completed verification run cannot contain an unfinished check");
  }
  const run = {
    id,
    command,
    startedAt,
    coordinatorMs,
    checks: projectedChecks,
    generation,
  };
  if (hasCancellation) {
    run.cancelledAfterMs = cancelledAfterMs;
    run.cancellationSignal = cancellationSignal;
  }
  return run;
}

function projectAssessment({ requestId, status, completedAt }) {
  if (!isUuid(requestId) || !TERMINAL_STATUSES.has(status) || !isTimestamp(completedAt)) {
    throw new Error("Invalid verifier timing assessment");
  }

  return {
    requestId,
    status,
    completedAt,
  };
}

function projectRuleAttempt({ attemptId, requestId, checkId, startedAt, durationMs, status }, tokenUsage) {
  if (
    !isUuid(attemptId) ||
    !isUuid(requestId) ||
    typeof checkId !== "string" ||
    checkId.length > 200 ||
    !CHECK_ID.test(checkId) ||
    !isTimestamp(startedAt) ||
    durationMs === null ||
    !isDuration(durationMs) ||
    !RULE_ATTEMPT_STATUSES.includes(status)
  ) {
    throw new Error("Invalid verifier rule attempt");
  }

  return {
    attemptId,
    requestId,
    checkId,
    startedAt,
    durationMs,
    status,
    usage: projectRuleAttemptUsage(tokenUsage),
  };
}

function projectRuleAttemptUsage(usage) {
  if (usage === null) return null;
  if (!usage || typeof usage !== "object") throw new Error("Invalid verifier rule attempt token usage");

  const { input, output, cacheRead, cacheWrite } = usage;
  if (![input, output, cacheRead, cacheWrite].every((count) => Number.isSafeInteger(count) && count >= 0)) {
    throw new Error("Invalid verifier rule attempt token usage");
  }
  return { input, output, cacheRead, cacheWrite };
}

async function workspaceKey(cwd) {
  const canonicalCwd = await realpath(cwd);
  return createHash("sha256").update(canonicalCwd).digest("hex");
}

function isOwned(info) {
  return !process.getuid || info.uid === process.getuid();
}

async function assertDirectory(path, unsafeMode) {
  const info = await lstat(path);
  if (!info.isDirectory() || !isOwned(info) || (info.mode & unsafeMode) !== 0) {
    throw new Error("Verifier timing directory is not privately controlled");
  }
}

// A project-local agent install must not add the observer's files to Git's
// changed-path selection, including when the command runs in a subdirectory.
async function requireExternalStorage(directory) {
  let ancestor = directory;
  for (;;) {
    try {
      ancestor = await realpath(ancestor);
      break;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      ancestor = dirname(ancestor);
    }
  }
  for (;;) {
    try {
      await lstat(join(ancestor, ".git"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) return;
      ancestor = parent;
      continue;
    }
    throw new Error("Timing storage must be outside a Git checkout");
  }
}

async function historyDirectory(
  section,
  { create = false, agentDirectory = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent") } = {},
) {
  const verifierDirectory = resolve(agentDirectory, "verifier");
  const timingDirectory = join(verifierDirectory, "timings");
  const directory = join(timingDirectory, section);
  if (create) {
    await requireExternalStorage(verifierDirectory);
    await mkdir(verifierDirectory, {
      mode: 0o700,
      recursive: true,
    });
  }
  // The existing verifier directory may be readable by others, but cannot be a link or writable by them.
  await assertDirectory(verifierDirectory, 0o022);
  for (const path of [timingDirectory, directory]) {
    if (create) {
      await mkdir(path, {
        mode: 0o700,
        recursive: true,
      });
    }
    await assertDirectory(path, 0o077);
  }
  return directory;
}

function recordName(timestamp, id, key) {
  const stem = `${String(timestamp).padStart(TIMESTAMP_WIDTH, "0")}-${id}`;
  if (key) {
    return `${stem}-${key}.json`;
  }
  return `${stem}.json`;
}

async function recordNames(directory, pattern, { filesOnly = false } = {}) {
  const entries = await readdir(directory, {
    withFileTypes: true,
  });
  const names = entries
    .filter((entry) => pattern.test(entry.name) && (!filesOnly || entry.isFile()))
    .map((entry) => entry.name);
  return names.sort().reverse();
}

async function unlinkIfPresent(path) {
  try {
    await unlink(path);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }
}

async function writeRecord(directory, name, record) {
  const destination = join(directory, name);
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(record));
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
  } finally {
    await unlinkIfPresent(temporary);
  }
}

async function pruneWorkspaceRecords(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = [];
  const progressNames = new Set();
  for (const entry of entries) {
    if (!entry.isFile()) continue;

    if (WORKSPACE_RECORD_NAME.test(entry.name)) {
      names.push(entry.name);
    } else if (PROGRESS_RECORD_NAME.test(entry.name)) {
      progressNames.add(entry.name);
    }
  }
  names.sort().reverse();
  const retainedByWorkspace = new Map();
  let retained = 0;
  // Apply each workspace cap before counting toward the global cap. The sort
  // key is immutable, so a finish cannot promote an old snapshot during pruning.
  for (const name of names) {
    const [, key] = WORKSPACE_RECORD_NAME.exec(name);
    const progressName = `${name}.progress`;
    const hasProgress = progressNames.delete(progressName);
    const workspaceCount = retainedByWorkspace.get(key) ?? 0;
    if (workspaceCount < MAX_WORKSPACE_RECORDS && retained < MAX_SECTION_RECORDS) {
      retainedByWorkspace.set(key, workspaceCount + 1);
      retained += 1;
      continue;
    }
    await unlinkIfPresent(join(directory, name));
    if (hasProgress) await unlinkIfPresent(join(directory, progressName));
  }

  // Handles abrupt exits between creation of a companion and the run snapshot.
  const orphanBefore = Date.now() - ORPHAN_PROGRESS_AGE_MS;
  for (const name of progressNames) {
    if (Number(name.slice(0, TIMESTAMP_WIDTH)) < orphanBefore) {
      await unlinkIfPresent(join(directory, name));
    }
  }
}

async function readRecord(directory, name, project, { maxBytes = Infinity } = {}) {
  let handle;
  try {
    handle = await open(join(directory, name), READ_FLAGS);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  try {
    const info = await handle.stat();
    if (!info.isFile() || !isOwned(info) || (info.mode & 0o077) !== 0) {
      throw new Error("Verifier timing record is not privately owned");
    }
    if (info.size > maxBytes) {
      throw new Error("Verifier timing record exceeds its size limit");
    }
    const contents = await handle.readFile("utf8");
    let record;
    try {
      record = JSON.parse(contents);
    } catch {
      throw new Error("Invalid verifier timing record JSON");
    }
    return project(record);
  } finally {
    await handle.close();
  }
}

async function existingHistory(section, pattern) {
  try {
    const directory = await historyDirectory(section);
    const names = await recordNames(directory, pattern);
    return {
      directory,
      names,
    };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

// A single explanation may follow several handles through the same marker history.
export function createTimingAssessmentReader() {
  let history;

  return (requestIds) =>
    readAssessments(
      requestIds,
      () => {
        history ??= existingHistory("assessments", ASSESSMENT_NAME);
        return history;
      },
      { ignoreUnavailable: true },
    );
}

async function readAssessments(
  requestIds,
  loadHistory = () => existingHistory("assessments", ASSESSMENT_NAME),
  { ignoreUnavailable = false } = {},
) {
  const assessments = new Map();
  if (requestIds.size === 0) {
    return assessments;
  }

  const history = await loadHistory();
  if (!history) {
    return assessments;
  }

  const { directory, names } = history;
  const retainedNames = ignoreUnavailable ? names.slice(0, MAX_ASSESSMENTS) : names;
  for (const name of retainedNames) {
    const [, requestId] = ASSESSMENT_NAME.exec(name);
    if (!requestIds.has(requestId) || assessments.has(requestId)) {
      continue;
    }

    try {
      const marker = await readRecord(directory, name, projectAssessment, { maxBytes: 4096 });
      if (!marker) {
        continue;
      }
      if (name !== recordName(marker.completedAt, marker.requestId)) {
        throw new Error("Verifier timing assessment does not match its record name");
      }
      assessments.set(requestId, marker);
    } catch (error) {
      if (!ignoreUnavailable) throw error;
    }
    if (assessments.size === requestIds.size) {
      break;
    }
  }
  return assessments;
}

function addCompletion(run, assessments) {
  let elapsedMs = run.coordinatorMs ?? 0;
  let isComplete = run.coordinatorMs !== null;
  for (const check of run.checks) {
    if (check.status !== "PENDING") {
      continue;
    }

    const marker = assessments.get(check.requestId);
    if (!marker || marker.completedAt < run.startedAt) {
      isComplete = false;
      continue;
    }
    check.finalStatus = marker.status;
    check.elapsedMs = marker.completedAt - run.startedAt;
    elapsedMs = Math.max(elapsedMs, check.elapsedMs);
  }
  run.fullRunMs = isComplete ? elapsedMs : null;
}

export function hashTimingToolCallId(toolCallId) {
  if (typeof toolCallId !== "string" || toolCallId.length === 0) {
    return undefined;
  }

  return createHash("sha256").update(toolCallId).digest("hex");
}

export async function saveTimingRun(cwd, record, { replaceFinding = false } = {}) {
  const run = projectRun(record);
  const { toolCallIdHash } = record;
  if (run.command === "automatic" && typeof toolCallIdHash === "string" && SHA256_PATTERN.test(toolCallIdHash)) {
    run.toolCallIdHash = toolCallIdHash;
  }

  const key = await workspaceKey(cwd);
  const directory = await historyDirectory("runs", {
    create: true,
  });
  const name = recordName(run.startedAt, run.id, key);
  // Live, owner-private companions are not part of the retained timing record.
  // The token joins atomic snapshots without presenting an older companion.
  const finding = record.finding;
  if (replaceFinding) {
    const progressName = `${name}.progress`;
    if (finding) {
      await writeRecord(directory, progressName, finding).catch(() => {});
    } else {
      await unlinkIfPresent(join(directory, progressName)).catch(() => {});
    }
  }
  if (finding) run.findingToken = finding.token;
  await writeRecord(directory, name, run);
  await pruneWorkspaceRecords(directory);
}

export async function saveTimingAssessment(assessment) {
  const marker = projectAssessment(assessment);
  const directory = await historyDirectory("assessments", {
    create: true,
  });
  const name = recordName(marker.completedAt, marker.requestId);
  await writeRecord(directory, name, marker);
  const names = await recordNames(directory, ASSESSMENT_NAME, {
    filesOnly: true,
  });
  for (const obsolete of names.slice(MAX_ASSESSMENTS)) {
    await unlinkIfPresent(join(directory, obsolete));
  }
}

export async function watchAutomaticTiming(agentDir, toolCallId, onRun, { findings = false } = {}) {
  const toolCallIdHash = hashTimingToolCallId(toolCallId);
  if (!agentDir || !toolCallIdHash) {
    return () => {};
  }

  const watchingSince = Date.now();
  const directory = await historyDirectory("runs", {
    create: true,
    agentDirectory: agentDir,
  });
  const pendingReads = new Map();
  let latestName = "";
  let isDisposed = false;

  function projectMatchingRun(record) {
    if (record?.command !== "automatic" || record.toolCallIdHash !== toolCallIdHash) {
      return null;
    }

    return {
      run: projectRun(record),
      findingToken: findings && isUuid(record.findingToken) ? record.findingToken : undefined,
    };
  }

  async function observeRun(name, key) {
    const read = Symbol();
    pendingReads.set(name, read);
    try {
      const observation = await readRecord(directory, name, projectMatchingRun);
      if (isDisposed || pendingReads.get(name) !== read || !observation || name < latestName) {
        return;
      }

      const { run, findingToken } = observation;
      if (name !== recordName(run.startedAt, run.id, key)) return;

      let finding;
      if (findingToken) {
        finding = await readRecord(directory, `${name}.progress`, projectScopedFinding, {
          maxBytes: MAX_PROGRESS_BYTES,
        }).catch(() => undefined);
        if (isDisposed || pendingReads.get(name) !== read || name < latestName) return;
        if (finding?.token !== findingToken) finding = undefined;
      }

      latestName = name;
      onRun(run, finding);
    } finally {
      if (pendingReads.get(name) === read) {
        pendingReads.delete(name);
      }
    }
  }

  const watcher = watch(
    directory,
    {
      persistent: false,
    },
    (event, name) => {
      // Writers atomically rename a complete snapshot into place. Observe only
      // published run names, never temporary writes or the rest of the history.
      if (isDisposed || event !== "rename" || !name || name < latestName) {
        return;
      }

      const match = WORKSPACE_RECORD_NAME.exec(name);
      if (!match || Number(name.slice(0, TIMESTAMP_WIDTH)) < watchingSince) return;

      const [, key] = match;
      observeRun(name, key).catch(() => {});
    },
  );

  function dispose() {
    if (isDisposed) return;

    isDisposed = true;
    pendingReads.clear();
    watcher.close();
  }

  watcher.on("error", dispose);
  return dispose;
}

export async function readTimingHistory(cwd, limit = 10) {
  const runs = await readTimingRuns(cwd, limit);
  const requestIds = new Set();

  for (const run of runs) {
    for (const check of run.checks) {
      if (check.requestId) {
        requestIds.add(check.requestId);
      }
    }
  }

  const assessments = await readAssessments(requestIds);
  for (const run of runs) {
    addCompletion(run, assessments);
  }

  return runs;
}

export async function readTimingRuns(cwd, limit) {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("Verifier timing history limit must be a nonnegative integer");
  }
  if (limit === 0) {
    return [];
  }

  let key;
  try {
    key = await workspaceKey(cwd);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const history = await existingHistory("runs", WORKSPACE_RECORD_NAME);
  if (!history) {
    return [];
  }

  const { directory, names } = history;
  const workspaceSuffix = `-${key}.json`;
  const maxResults = Math.min(limit, MAX_WORKSPACE_RECORDS);
  const runs = [];
  for (const name of names) {
    if (runs.length >= maxResults) {
      break;
    }
    if (!name.endsWith(workspaceSuffix)) {
      continue;
    }

    const run = await readRecord(directory, name, projectRun);
    if (!run) {
      continue;
    }
    if (name !== recordName(run.startedAt, run.id, key)) {
      throw new Error("Verifier timing run does not match its record name");
    }
    runs.push(run);
  }

  return runs;
}

async function privateRuleAttemptFile(path) {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }

  if (!info.isFile() || !isOwned(info) || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
    throw new Error("Verifier rule attempt database or sidecar is not privately owned");
  }
  return info;
}

async function withRuleAttemptDatabase(operation, { create = false } = {}) {
  let directory;
  try {
    directory = await historyDirectory(RULE_ATTEMPT_SECTION, { create });
  } catch (error) {
    if (!create && error.code === "ENOENT") return null;
    throw error;
  }

  const databasePath = join(directory, RULE_ATTEMPT_DATABASE);
  const databaseFile = await privateRuleAttemptFile(databasePath);
  if (!create && !databaseFile?.size) return null;

  // SQLite opens these by name; the private directory prevents other users
  // from replacing them after validation, and SQLite inherits the DB mode.
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    await privateRuleAttemptFile(databasePath + suffix);
  }

  if (!databaseFile) {
    try {
      // Finish precreation before another local analytics call can open SQLite.
      const fd = openSync(databasePath, "wx", 0o600);
      closeSync(fd);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await privateRuleAttemptFile(databasePath);
    }
  }

  const { default: Database } = await import("libsql");
  const fileUrl = pathToFileURL(databasePath);
  // An explicit local URI prevents SQLite from creating a replacement file.
  fileUrl.searchParams.set("mode", create ? "rw" : "ro");
  const database = new Database(fileUrl.href, { timeout: RULE_ATTEMPT_BUSY_TIMEOUT_MS });
  try {
    return operation(database, !databaseFile?.size);
  } finally {
    database.close();
  }
}

export async function saveRuleAttempt(cwd, record) {
  const { attemptId, requestId, checkId, startedAt, durationMs, status, usage } = projectRuleAttempt(
    record,
    record.usage,
  );
  const key = await workspaceKey(cwd);
  const now = Date.now();
  const cutoff = now - RULE_ATTEMPT_RETENTION_MS;
  const utcDay = Math.floor(now / DAY_MS);

  await withRuleAttemptDatabase(
    (database, needsSchema) => {
      const writeAttempt = database.transaction(() => {
        if (needsSchema) database.exec(RULE_ATTEMPT_SCHEMA);

        const { changes } = database
          .prepare(
            `
        INSERT INTO rule_attempt_maintenance (id, last_pruned_day) VALUES (1, ?)
        ON CONFLICT (id) DO UPDATE SET last_pruned_day = excluded.last_pruned_day
        WHERE last_pruned_day < excluded.last_pruned_day
      `,
          )
          .run(utcDay);
        if (changes > 0) {
          database.prepare("DELETE FROM rule_attempts WHERE started_at < ?").run(cutoff);
        }

        if (startedAt >= cutoff) {
          database
            .prepare(
              `
          INSERT OR REPLACE INTO rule_attempts (
            workspace_key, started_at, attempt_id, request_id, check_id, duration_ms, status,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
            )
            .run(
              key,
              startedAt,
              attemptId,
              requestId,
              checkId,
              durationMs,
              status,
              usage?.input ?? null,
              usage?.output ?? null,
              usage?.cacheRead ?? null,
              usage?.cacheWrite ?? null,
            );
        }
      });
      writeAttempt.immediate();
    },
    { create: true },
  );
}

export async function readRuleAttempts(cwd) {
  let key;
  try {
    key = await workspaceKey(cwd);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const cutoff = Date.now() - RULE_ATTEMPT_RETENTION_MS;
  const attempts = await withRuleAttemptDatabase((database) => {
    const rows = database
      .prepare(
        `
      SELECT
        attempt_id AS attemptId, request_id AS requestId, check_id AS checkId,
        started_at AS startedAt, duration_ms AS durationMs, status,
        input_tokens AS input, output_tokens AS output,
        cache_read_tokens AS cacheRead, cache_write_tokens AS cacheWrite
      FROM rule_attempts
      WHERE workspace_key = ? AND started_at >= ?
      ORDER BY started_at DESC, attempt_id DESC
    `,
      )
      .iterate(key, cutoff);

    return Array.from(rows, (row) => {
      const hasUsage = row.input !== null || row.output !== null || row.cacheRead !== null || row.cacheWrite !== null;
      return projectRuleAttempt(row, hasUsage ? row : null);
    });
  });
  return attempts ?? [];
}
