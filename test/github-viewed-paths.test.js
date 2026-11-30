import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { readViewedPaths } from "#root/omp-plugin/github-viewed-paths.js";

const PR = "https://github.com/upstream/project/pull/42";

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, ...args], {
    encoding: "utf8",
  }).trim();
}

async function fixture(t, remote = "git@github.com:Upstream/Project.git") {
  const cwd = await mkdtemp(join(tmpdir(), "omp-verifier-viewed-paths-"));
  const { PATH, GH_HOST, GH_REPO, GH_DEBUG } = process.env;
  t.after(async () => {
    for (const [name, value] of Object.entries({ PATH, GH_HOST, GH_REPO, GH_DEBUG })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(cwd, { recursive: true, force: true });
  });

  git(cwd, "init", "--quiet", "--initial-branch=main");
  git(cwd, "config", "user.name", "Viewed paths test");
  git(cwd, "config", "user.email", "viewed-paths@example.invalid");
  git(cwd, "commit", "--quiet", "--allow-empty", "-m", "base");
  const baseCommit = git(cwd, "rev-parse", "HEAD");
  git(cwd, "switch", "--quiet", "--create", "topic");
  git(cwd, "commit", "--quiet", "--allow-empty", "-m", "head");
  const headCommit = git(cwd, "rev-parse", "HEAD");
  git(cwd, "remote", "add", "origin", remote);

  const tools = join(cwd, "tools");
  const calls = join(tools, "calls.jsonl");
  await mkdir(tools);
  await writeFile(calls, "");
  await writeFile(join(tools, "gh"), `#!${process.execPath}
const { execFileSync } = require("node:child_process");
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const calls = join(__dirname, "calls.jsonl");
const index = readFileSync(calls, "utf8").split("\\n").length - 1;
appendFileSync(calls, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.GH_HOST || process.env.GH_REPO || process.env.GH_DEBUG) process.exit(1);
const responses = JSON.parse(readFileSync(join(__dirname, "responses.json"), "utf8"));
const response = responses[index];
if (!response) process.exit(1);
const { fixtureCheckout, fixtureExitCode, fixtureStdout, ...body } = response;
if (fixtureCheckout) execFileSync("git", ["switch", "--quiet", fixtureCheckout]);
process.stdout.write(fixtureStdout ?? JSON.stringify(body));
process.exitCode = fixtureExitCode ?? 0;
`, { mode: 0o755 });
  process.env.PATH = [tools, PATH].join(delimiter);
  process.env.GH_HOST = "unrelated.invalid";
  process.env.GH_REPO = "unrelated.invalid/other/project";
  process.env.GH_DEBUG = "api";

  return {
    cwd,
    delivery: {
      baseRef: "refs/heads/main",
      baseCommit,
      headCommit,
    },
  };
}

function file(path, viewerViewedState = "VIEWED", changeType = "MODIFIED") {
  return { path, viewerViewedState, changeType };
}

function page(delivery, nodes, { changedFiles = nodes.length, endCursor = null } = {}) {
  return {
    data: {
      viewer: {
        id: "viewer-1",
        login: "reviewer",
      },
      repository: {
        nameWithOwner: "Upstream/Project",
        pullRequest: {
          number: 42,
          url: PR,
          state: "OPEN",
          baseRefName: "main",
          baseRefOid: delivery.baseCommit,
          headRefOid: delivery.headCommit,
          headRepository: {
            nameWithOwner: "fork/project",
          },
          changedFiles,
          files: {
            totalCount: changedFiles,
            pageInfo: {
              hasNextPage: endCursor !== null,
              endCursor,
            },
            nodes,
          },
        },
      },
    },
  };
}

function respond(cwd, ...responses) {
  return writeFile(join(cwd, "tools", "responses.json"), JSON.stringify(responses));
}

async function cliCalls(cwd) {
  const calls = await readFile(join(cwd, "tools", "calls.jsonl"), "utf8");
  return calls.split("\n").filter(Boolean).map(line => JSON.parse(line));
}

test("returns only exact VIEWED paths after receiving every page for the authenticated viewer", async t => {
  const { cwd, delivery } = await fixture(t);
  await respond(cwd,
    page(delivery, [file("src/naïve File.js"), file("src/unread.js", "UNVIEWED")], {
      changedFiles: 4,
      endCursor: "page-2 {owner} @not-a-file",
    }),
    page(delivery, [file("src/Dismissed.js", "DISMISSED"), file("src/file name.js")], { changedFiles: 4 }),
  );

  const paths = await readViewedPaths(cwd, PR, delivery);

  assert.deepEqual(paths, ["src/naïve File.js", "src/file name.js"]);
  const calls = await cliCalls(cwd);
  assert.equal(calls.length, 2);
  const [first, second] = calls;
  for (const args of calls) {
    assert.deepEqual(args.slice(0, 7), ["api", "graphql", "--hostname", "github.com", "--method", "POST", "--raw-field"]);
    assert.match(args[7], /^query=query\s/);
  }
  const fields = ["--raw-field", "owner=upstream", "--raw-field", "name=project", "--field", "number=42"];
  assert.deepEqual(first.slice(8), fields);
  assert.deepEqual(second.slice(8), [...fields, "--raw-field", "after=page-2 {owner} @not-a-file"]);
});

test("recognizes a matching live head fork remote and derives the slash-containing base branch", async t => {
  const { cwd, delivery } = await fixture(t, "ssh://git@github.com/fork/project.git");
  delivery.baseRef = "refs/remotes/origin/stack/base";
  git(cwd, "update-ref", delivery.baseRef, delivery.baseCommit);
  const response = page(delivery, [file("src/viewed.js")]);
  response.data.repository.pullRequest.baseRefName = "stack/base";
  await respond(cwd, response);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), ["src/viewed.js"]);
});

test("accepts a pinned commit as the base when no branch name can be derived", async t => {
  const { cwd, delivery } = await fixture(t, "https://github.com/upstream/project");
  delivery.baseRef = delivery.baseCommit;
  const response = page(delivery, [file("src/viewed.js")]);
  response.data.repository.pullRequest.baseRefName = "stack/base";
  await respond(cwd, response);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), ["src/viewed.js"]);
});

test("keeps rename and copy paths reviewable without transferring viewed state across names", async t => {
  const { cwd, delivery } = await fixture(t);
  delivery.renames = [{ from: "src/old.js", to: "src/new.js" }];
  await respond(cwd, page(delivery, [
    file("src/old.js", "VIEWED", "DELETED"),
    file("src/new.js", "VIEWED", "ADDED"),
    file("src/host-rename.js", "VIEWED", "RENAMED"),
    file("src/host-copy.js", "VIEWED", "COPIED"),
    file("src/safe.js"),
  ]));

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), ["src/safe.js"]);
});

test("never sends credentials for non-canonical or non-GitHub PR links", async t => {
  const { cwd, delivery } = await fixture(t);

  for (const url of [
    "https://github.example/upstream/project/pull/42",
    "https://github.com.evil.invalid/upstream/project/pull/42",
    "https://github.com@evil.invalid/upstream/project/pull/42",
    "https://account@github.com/upstream/project/pull/42",
    "https://github.com:443/upstream/project/pull/42",
    "http://github.com/upstream/project/pull/42",
    "https://github.com/upstream/project/pull/42?from=files",
    "https://github.com/upstream/project/pull/42/files",
    "https://github.com/upstream/../pull/42",
  ]) {
    assert.deepEqual(await readViewedPaths(cwd, url, delivery), [], url);
  }
  assert.deepEqual(await cliCalls(cwd), []);
});

test("does not authenticate or query a checkout without a GitHub fetch URL", async t => {
  const { cwd, delivery } = await fixture(t, "https://github.com/other@evil.invalid/upstream/project.git");
  git(cwd, "remote", "set-url", "--push", "origin", "git@github.com:upstream/project.git");

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
  assert.deepEqual(await cliCalls(cwd), []);
});

test("does not trust an open PR in a checkout unrelated to either its base or head repository", async t => {
  const { cwd, delivery } = await fixture(t, "git@github.com:another/project.git");
  await respond(cwd, page(delivery, [file("src/viewed.js")]));

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

for (const [field, value] of [
  ["number", 43],
  ["url", "https://github.com/moved/project/pull/42"],
  ["state", "MERGED"],
  ["baseRefName", "wrong-branch"],
  ["baseRefOid", "a".repeat(40)],
  ["headRefOid", "b".repeat(40)],
]) {
  test(`keeps all paths when the live pull request reports ${field}=${value}`, async t => {
    const { cwd, delivery } = await fixture(t);
    const response = page(delivery, [file("src/viewed.js")]);
    response.data.repository.pullRequest[field] = value;
    await respond(cwd, response);

    assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
  });
}

test("does not use viewed states when GitHub does not identify the authenticated viewer", async t => {
  const { cwd, delivery } = await fixture(t);
  const response = page(delivery, [file("src/viewed.js")]);
  response.data.viewer = null;
  await respond(cwd, response);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("discards earlier VIEWED paths when the viewer changes mid-pagination", async t => {
  const { cwd, delivery } = await fixture(t);
  const first = page(delivery, [file("src/first.js")], { changedFiles: 2, endCursor: "page-2" });
  const second = page(delivery, [file("src/second.js")], { changedFiles: 2 });
  second.data.viewer.id = "viewer-2";
  await respond(cwd, first, second);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("discards earlier VIEWED paths when PR revisions move mid-pagination", async t => {
  const { cwd, delivery } = await fixture(t);
  await respond(cwd,
    page(delivery, [file("src/first.js")], { changedFiles: 2, endCursor: "page-2" }),
    page({ ...delivery, headCommit: "b".repeat(40) }, [file("src/second.js")], { changedFiles: 2 }),
  );

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("discards viewed paths if the local checkout moves while GitHub responds", async t => {
  const { cwd, delivery } = await fixture(t);
  const response = page(delivery, [file("src/viewed.js")]);
  response.fixtureCheckout = "main";
  await respond(cwd, response);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("does not use a terminal page that accounts for fewer files than GitHub says changed", async t => {
  const { cwd, delivery } = await fixture(t);
  await respond(cwd, page(delivery, [file("src/viewed.js")], { changedFiles: 2 }));

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("does not use a capped file connection even if all of its nodes were returned", async t => {
  const { cwd, delivery } = await fixture(t);
  const response = page(delivery, [file("src/viewed.js")]);
  response.data.repository.pullRequest.changedFiles = 2;
  await respond(cwd, response);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("duplicate paths do not count toward pagination completeness", async t => {
  const { cwd, delivery } = await fixture(t);
  await respond(cwd,
    page(delivery, [file("src/duplicate.js")], { changedFiles: 2, endCursor: "page-2" }),
    page(delivery, [file("src/duplicate.js")], { changedFiles: 2 }),
  );

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("repeated cursors stop pagination without trusting any previous pages", async t => {
  const { cwd, delivery } = await fixture(t);
  await respond(cwd,
    page(delivery, [file("src/first.js")], { changedFiles: 3, endCursor: "page-2" }),
    page(delivery, [file("src/second.js")], { changedFiles: 3, endCursor: "page-2" }),
  );

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
  assert.equal((await cliCalls(cwd)).length, 2);
});

test("bounds pagination even when GitHub keeps returning new cursors and files", async t => {
  const { cwd, delivery } = await fixture(t);
  const pages = Array.from({ length: 31 }, (_, index) => page(delivery, [file(`src/page-${index}.js`)], {
    changedFiles: 31,
    endCursor: `cursor-${index}`,
  }));
  await respond(cwd, ...pages);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
  assert.equal((await cliCalls(cwd)).length, 30);
});

for (const [label, malformedNode] of [
  ["invalid path", file("src/../ambiguous.js")],
  ["unrecognized state", file("src/ambiguous.js", "UNKNOWN")],
  ["null node", null],
]) {
  test(`keeps all paths when the file connection contains a ${label}`, async t => {
    const { cwd, delivery } = await fixture(t);
    await respond(cwd, page(delivery, [file("src/viewed.js"), malformedNode]));

    assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
  });
}

test("GraphQL errors invalidate data even when they accompany a complete response", async t => {
  const { cwd, delivery } = await fixture(t);
  const response = page(delivery, [file("src/viewed.js")]);
  response.errors = [{ message: "GraphQL returned partial data" }];
  await respond(cwd, response);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("an authentication failure cannot yield a viewed snapshot", async t => {
  const { cwd, delivery } = await fixture(t);
  await respond(cwd, { fixtureExitCode: 4, fixtureStdout: "" });

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("a later HTTP error invalidates any paths already read", async t => {
  const { cwd, delivery } = await fixture(t);
  await respond(cwd,
    page(delivery, [file("src/first.js")], { changedFiles: 2, endCursor: "page-2" }),
    { fixtureExitCode: 1, fixtureStdout: '{"message":"API rate limit exceeded"}' },
  );

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("malformed JSON leaves viewed suppression disabled", async t => {
  const { cwd, delivery } = await fixture(t);
  await respond(cwd, { fixtureStdout: "{ not JSON" });

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});

test("stops reading GraphQL pages that exceed the response size bound", async t => {
  const { cwd, delivery } = await fixture(t);
  const response = page(delivery, [file("src/viewed.js")]);
  response.extensions = { padding: "x".repeat(1_000_000) };
  await respond(cwd, response);

  assert.deepEqual(await readViewedPaths(cwd, PR, delivery), []);
});
