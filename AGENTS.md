# OMP Verifier Agent Notes

This repo ships an OMP plugin that injects verifier guidance and dispatches declared checks, including a bounded project-lint catalog.

## Local workflow

- Keep runtime extension code in `omp-plugin/`, the packaged CLI in `bin/`, and reusable verifier guidance in `WATCHDOG.md`.
- Every change is a release: issue with acceptance criteria and learner coverage, issue-named branch, linked draft PR, complete self-review, focused QA, required checks, merge commit, remote reinstall, and fresh-process behavior verification.
- Run `npm run release:check` before committing and again after any fixup.
- After merge, fetch and prune, return to synchronized `main`, then reinstall the pushed remote plugin:

```bash
npm run reinstall
```

- Do not claim the release installed until the installed version and changed behavior are observed in a new OMP process.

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

- `/verifier` and `/verifier status` report setup, not live activity. `--details` includes advisor names, the active generation, and file paths.
- `/verifier checks` and `/verifier verify` expose explicit manifest checks.
- The installed `verifier:project-lint` manifest discovers and executes existing lint tooling for JavaScript/TypeScript, Ruby, Go, Python, and Shell; it does not provision tools.
- `/verifier uninstall` removes only the marked verifier advisor block and unchanged generated guidance; it does not uninstall the package.
- In advisor mode, plugin load preserves or restores OMP's stock `default` advisor, inserts `verifier` second with `bash`, and refreshes `<agent-dir>/verifier/WATCHDOG.md` with the installed coordinator path.
- In command-only mode, keep manual commands and their runtime available without installing the managed advisor or injecting request guidance. Activation is independent of manual tier selection.
- Automatic Budget runs formatting and lint after a turn changes files in the selected checkout. It neither registers the advisor nor considers project-required or semantic reviews.
- Advisor source checks apply to current PR/MR changes, not routine housekeeping. Resource verification is opt-in. `PASS`, `SUPPRESSED`, and no results stay silent; `FAIL` and `BLOCKED` use standard blocker advice.
- Independent advisors remain untouched.
- Plugin uninstall cleanup removes only the marked verifier advisor block and unchanged guidance file.
- `WATCHDOG.md` is the generated-guidance template, not a user customization surface.
