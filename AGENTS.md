# OMP Verifier Agent Notes

This repo ships an OMP plugin that injects verifier guidance and dispatches declared checks, including a bounded project-lint catalog.

## Local workflow

- Keep runtime extension code in `omp-plugin/`, the packaged CLI in `bin/`, and durable verifier guidance in `docs/references/`.
- Every change is a release: issue with acceptance criteria and learner coverage, issue-named branch, linked draft PR, complete self-review, focused QA, required checks, merge commit, remote reinstall, and fresh-process behavior verification.
- Run `npm run release:check` before committing and again after any fixup.
- After merge, fetch and prune, return to synchronized `main`, then reinstall the pushed remote plugin:

```bash
npm run reinstall
```

- Do not claim the release installed until the installed version and changed behavior are observed in a new OMP process.

For `omp-plugin/automatic-review-worker.js` prompt-result diagnostics, use the [OMP 19.9.1 RPC producer evidence](docs/references/omp-rpc-prompt-result.md#http-status-in-prompt-results) when reviewing which fields can appear in reports.

## Project lint requirement

- Advisor lint feedback uses the declared `verifier:project-lint` check with the actual changed paths; it discovers this checkout's existing `npm run lint` command. Do not duplicate it as a separate `project:lint` requirement or replace scoped automatic selection with a clean-worktree manual check. Development/readiness still requires observed `npm run lint` exit 0 for all maintained JavaScript and module entries, with zero warnings. Violations are FAIL; missing dependencies/configuration or an unexecuted check is BLOCKED. Restore the documented setup before retrying, and do not provision linters in consumer repositories.

## Product rule

Less is more. Do not add task agents, planning tools, PR checkout, app booting, GitHub comments, or a custom runtime unless explicitly requested.

Verifier output must be evidence-first:

- Start from the quality standard.
- Run or specify targeted checks.
- Report `PASS`, `FAIL`, or `BLOCKED`.
- Do not call a verification successful without observed evidence.

## Scope

Current scope:

- `/verifier status` reports shared profile settings and whether automatic checks apply here. `--details` includes the active generation.
- `/verifier checks` and `/verifier run` expose declared checks. Saved semantic requests require explicit dispatch.
- The installed `verifier:project-lint` manifest discovers existing lint tools for JavaScript/TypeScript, Ruby, Go, Python, and Shell. It does not provision tools.
- Automatic mode enables project tools and model calls profile-wide. Budget includes scripts and tiny-capable rules; Balanced adds small-model rules; Quality includes all applicable checks. After-edit feedback never satisfies project-required reviews.
- Startup removes only the retired marked advisor block and unchanged generated guidance. Independent advisors are untouched. OMP owns package install and uninstall.
