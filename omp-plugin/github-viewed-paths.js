import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { deliveryGit } from "#root/omp-plugin/delivery-git.js";

const execute = promisify(execFile);
const GITHUB_PR_URL = /^https:\/\/github\.com\/([a-z0-9-]+)\/([a-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/i;
const GITHUB_FETCH_URL = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([a-z0-9-]+)\/([a-z0-9_.-]+)\/?$/i;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const PATCH_STATUSES = new Set(["ADDED", "DELETED", "MODIFIED", "CHANGED", "RENAMED", "COPIED"]);
const VIEWED_STATES = new Set(["UNVIEWED", "DISMISSED", "VIEWED"]);
const PAGE_SIZE = 100;
const MAX_PAGES = 30;
const MAX_PAGE_BYTES = 1_000_000;
const LOOKUP_TIMEOUT_MS = 10_000;
const QUERY = `query ViewedFiles($owner: String!, $name: String!, $number: Int!, $after: String) {
  viewer { id login }
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      number url state baseRefName baseRefOid headRefOid changedFiles
      headRepository { nameWithOwner }
      files(first: ${PAGE_SIZE}, after: $after) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { path changeType viewerViewedState }
      }
    }
  }
}`;

export async function readViewedPaths(repositoryRoot, githubPr, delivery) {
  const target = pullRequestTarget(githubPr);
  if (!target || !isCapturedDelivery(delivery)) {
    return [];
  }

  try {
    const checkout = await checkoutIdentity(repositoryRoot, delivery);
    if (!checkout || !checkout.projects.size) {
      return [];
    }

    const excludedPaths = new Set();
    for (const { from, to } of delivery.renames ?? []) {
      excludedPaths.add(from);
      excludedPaths.add(to);
    }

    const viewedPaths = await readPages(repositoryRoot, target, checkout, delivery, excludedPaths);
    if (!viewedPaths.length || !await checkoutStillMatches(repositoryRoot, delivery)) {
      return [];
    }

    return viewedPaths;
  } catch {
    // Incomplete optional host evidence must never narrow verification scope.
    return [];
  }
}

function pullRequestTarget(url) {
  if (typeof url !== "string" || url !== url.trim()) {
    return null;
  }

  const match = GITHUB_PR_URL.exec(url);
  if (!match) {
    return null;
  }

  const [, owner, name, digits] = match;
  const number = Number(digits);
  if (name === "." || name === ".." || number > 2_147_483_647) {
    return null;
  }

  return { owner, name, number, project: `${owner}/${name}`.toLowerCase() };
}

function isCapturedDelivery(delivery) {
  const { renames = [] } = delivery ?? {};
  return typeof delivery?.baseRef === "string" && !!delivery.baseRef &&
    [delivery.baseCommit, delivery.headCommit].every(commit => typeof commit === "string" && COMMIT.test(commit)) &&
    Array.isArray(renames) && renames.every(rename => isFilePath(rename?.from) && isFilePath(rename?.to));
}

async function checkoutIdentity(repositoryRoot, delivery) {
  const [remotes, symbolicBase, matchesDelivery] = await Promise.all([
    deliveryGit(repositoryRoot, ["remote"]),
    deliveryGit(repositoryRoot, ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", delivery.baseRef]),
    checkoutStillMatches(repositoryRoot, delivery),
  ]);
  const names = remotes.trimEnd().split("\n").filter(Boolean);
  if (!matchesDelivery || !names.length || names.length > 32) {
    return null;
  }

  const projects = new Set();
  for (const name of names) {
    const url = (await deliveryGit(repositoryRoot, ["remote", "get-url", "--", name])).replace(/\n$/, "");
    if (url !== url.trim()) continue;

    const match = GITHUB_FETCH_URL.exec(url);
    if (!match) continue;

    const repo = match[2].replace(/\.git$/i, "");
    if (repo && repo !== "." && repo !== "..") {
      projects.add(`${match[1]}/${repo}`.toLowerCase());
    }
  }

  const baseRef = symbolicBase.trimEnd();
  let baseBranch;
  if (baseRef.startsWith("refs/heads/")) {
    baseBranch = baseRef.slice("refs/heads/".length);
  } else if (baseRef.startsWith("refs/remotes/")) {
    const trackingRemotes = names.filter(name => baseRef.startsWith(`refs/remotes/${name}/`));
    if (trackingRemotes.length !== 1) {
      return null;
    }
    baseBranch = baseRef.slice(`refs/remotes/${trackingRemotes[0]}/`.length);
  }

  return { projects, baseBranch };
}

async function checkoutStillMatches(repositoryRoot, delivery) {
  const [base, head] = await Promise.all([delivery.baseRef, "HEAD"].map(ref => (
    deliveryGit(repositoryRoot, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])
  )));
  return base.trim() === delivery.baseCommit && head.trim() === delivery.headCommit;
}

async function readPage(target, after, options) {
  const { owner, name, number } = target;
  const args = [
    "api", "graphql", "--hostname", "github.com", "--method", "POST",
    "--raw-field", `query=${QUERY}`,
    "--raw-field", `owner=${owner}`,
    "--raw-field", `name=${name}`,
    "--field", `number=${number}`,
  ];
  if (after !== null) {
    args.push("--raw-field", `after=${after}`);
  }

  const { stdout } = await execute("gh", args, options);
  const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
  if (Object.hasOwn(payload, "errors")) {
    throw new Error("GitHub GraphQL returned an incomplete result");
  }
  return payload.data;
}

function snapshotIdentity(data, target, checkout, delivery) {
  const { viewer, repository } = data ?? {};
  const pull = repository?.pullRequest;
  const observed = pullRequestTarget(pull?.url);

  // baseRefOid is the PR's recorded base, not the current tip of its target branch.

  if (typeof viewer?.id !== "string" || !viewer.id.trim() || typeof viewer.login !== "string" || !viewer.login.trim() ||
      observed?.number !== target.number || observed.project !== target.project || pull.number !== target.number ||
      repository.nameWithOwner?.toLowerCase() !== target.project || pull.state !== "OPEN" ||
      pull.baseRefOid !== delivery.baseCommit || pull.headRefOid !== delivery.headCommit ||
      typeof pull.baseRefName !== "string" || !pull.baseRefName.trim() ||
      (checkout.baseBranch !== undefined && pull.baseRefName !== checkout.baseBranch) ||
      !Number.isInteger(pull.changedFiles) || pull.changedFiles < 0 || pull.changedFiles > PAGE_SIZE * MAX_PAGES) {
    return null;
  }

  const headProject = pull.headRepository?.nameWithOwner?.toLowerCase();
  if (!checkout.projects.has(target.project) && !checkout.projects.has(headProject)) {
    return null;
  }

  return JSON.stringify([viewer.id, viewer.login, pull.baseRefName, headProject, pull.changedFiles]);
}

function isFilePath(path) {
  return typeof path === "string" && path.isWellFormed() && !path.includes("\0") &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}

function isFileNode(node) {
  return isFilePath(node?.path) && PATCH_STATUSES.has(node.changeType) && VIEWED_STATES.has(node.viewerViewedState);
}

async function readPages(repositoryRoot, target, checkout, delivery, excludedPaths) {
  const env = { ...process.env, GH_PROMPT_DISABLED: "1" };
  delete env.GH_HOST;
  delete env.GH_REPO;
  delete env.GH_DEBUG;
  const options = {
    cwd: repositoryRoot,
    env,
    encoding: "buffer",
    maxBuffer: MAX_PAGE_BYTES,
    timeout: LOOKUP_TIMEOUT_MS,
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  };

  const paths = new Set();
  const cursors = new Set();
  const viewedPaths = [];
  let identity;
  let after = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await readPage(target, after, options);
    const observed = snapshotIdentity(data, target, checkout, delivery);
    if (!observed || (identity !== undefined && observed !== identity)) {
      return [];
    }
    identity = observed;

    const { changedFiles, files } = data.repository.pullRequest;
    const { hasNextPage, endCursor } = files?.pageInfo ?? {};
    const nodes = files?.nodes;
    if (files?.totalCount !== changedFiles || typeof hasNextPage !== "boolean" ||
        !Array.isArray(nodes) || nodes.length > PAGE_SIZE || paths.size + nodes.length > changedFiles) {
      return [];
    }

    for (const node of nodes) {
      if (!isFileNode(node) || paths.has(node.path)) {
        return [];
      }
      paths.add(node.path);

      // The GraphQL file node identifies only the destination of a rename or copy.
      if (node.viewerViewedState === "VIEWED" && node.changeType !== "RENAMED" && node.changeType !== "COPIED" &&
          !excludedPaths.has(node.path)) {
        viewedPaths.push(node.path);
      }
    }

    if (!hasNextPage) {
      if (paths.size !== changedFiles) {
        return [];
      }
      return viewedPaths;
    }

    if (!nodes.length || paths.size >= changedFiles || typeof endCursor !== "string" || !endCursor || cursors.has(endCursor)) {
      return [];
    }
    cursors.add(endCursor);
    after = endCursor;
  }

  return [];
}

export default readViewedPaths;
