import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const cliPath = fileURLToPath(new URL("../bin/omp-verifier.js", import.meta.url));
export const policySource =
  "export function positive(value) { if (value <= 0) throw new RangeError(); return value; }\n";

export async function createSemanticCliProject(t, { source, cost, executableChecks = [], files } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omp-verifier-semantic-cli-"));
  t.after(() =>
    rm(root, {
      recursive: true,
      force: true,
    }),
  );
  const provider = join(root, "plugins", "node_modules", "publisher");
  const cacheDirectory = join(root, "private-cache");
  await mkdir(provider, {
    recursive: true,
  });
  await mkdir(join(root, "src"));
  const sources = files ?? {
    "src/policy.js": source ?? policySource,
    "src/first.js": "export const first = true;\n",
    "src/second.js": "export const second = true;\n",
  };
  for (const [path, contents] of Object.entries(sources)) {
    await writeFile(join(root, path), contents);
  }
  await writeFile(join(provider, "standard.md"), "The positive function rejects non-positive inputs.\n");
  const contract = {
    version: 1,
    standardId: "publisher:alignment",
    source: "./standard.md",
    gold: "The positive function rejects non-positive inputs.",
    requiredContext: ["changed-code"],
    rubric: [
      {
        id: "validation",
        question: "Does positive enforce its input invariant?",
      },
    ],
  };
  await writeFile(join(provider, "alignment.json"), JSON.stringify(contract));
  const manifest = {
    name: "publisher",
    version: "1.0.0",
    omp: {
      extensions: ["./index.js"],
      verifications: [
        {
          id: "publisher:alignment",
          label: "Positive Validation",
          description: "Assesses the validation invariant.",
          mode: "agentic",
          cost,
          contract: "./alignment.json",
          pathTriggers: ["src/*.js"],
        },
        ...executableChecks.map(({ name, cost, timeoutMs }) => ({
          id: `publisher:${name}`,
          label: name,
          description: "Checks the selected paths",
          entry: "./paths.mjs",
          executionScope: "changed-files",
          cost,
          timeoutMs,
        })),
      ],
    },
  };
  await writeFile(join(provider, "package.json"), JSON.stringify(manifest));
  if (executableChecks.length) {
    await writeFile(
      join(provider, "paths.mjs"),
      `
const paths = JSON.parse(process.env.OMP_VERIFIER_CHANGED_PATHS);
const hasPolicy = paths.includes("src/policy.js");
process.stdout.write(JSON.stringify({
  status: hasPolicy ? "FAIL" : "BLOCKED",
  summary: hasPolicy ? "Policy needs repair" : "Policy source was not selected",
  evidence: paths.join(", "),
}));
process.exitCode = 1;
`,
    );
  }
  const gitOptions = {
    cwd: root,
  };
  execFileSync("git", ["init", "--quiet"], gitOptions);
  execFileSync("git", ["add", "."], gitOptions);
  execFileSync(
    "git",
    ["-c", "user.name=Verifier Tests", "-c", "user.email=test@example.com", "commit", "--quiet", "-m", "baseline"],
    gitOptions,
  );
  const env = {
    ...process.env,
    PI_CODING_AGENT_DIR: join(root, "agent"),
    OMP_VERIFIER_SEMANTIC_CACHE: cacheDirectory,
  };
  function run(args, input, envOverrides) {
    return spawnSync(process.execPath, [cliPath, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...env, ...envOverrides },
      input,
    });
  }
  return { root, cacheDirectory, run };
}

export async function semanticCliFixture(t, { source } = {}) {
  const project = await createSemanticCliProject(t, { source });
  const automatic = ["automatic", "src/policy.js"];
  if (source !== undefined) {
    automatic.push("--max-source-bytes", "64000");
  }
  const prepared = project.run(automatic);
  assert.equal(prepared.status, 0, prepared.stderr);
  const result = JSON.parse(prepared.stdout)[0];
  assert.equal(result.status, "PENDING");
  return {
    ...project,
    request: result.reviewRequest,
  };
}
