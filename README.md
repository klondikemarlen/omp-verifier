# OMP Verifier

Run verification on demand with `/verifier run` in OMP or `verifier run` in a terminal. Both use the same rule selection and reporting. One mode and one tier apply across projects in the OMP profile, with Manual and Balanced as the defaults.

## Documentation

- [Documentation Map](docs/index.md) — product, release, and reference-guide routing.
- [Feature Inventory](docs/design/feature-inventory.md) — quick guide and complete feature list with stable decision IDs.
- [Verifier Concepts Reference](docs/references/verifier-concepts-reference.md) — runtime lifecycle and verification contracts.

## Scope

Verification contracts come from installed providers and project configuration. Model reviews assess a supplied standard against current evidence. Automatic model feedback requires opt-in and does not replace explicit delivery review. Verifier does not install a background advisor or change model settings. Silence is not proof a check ran; a missing prerequisite is `BLOCKED`, not approval.

## Install and uninstall

```bash
omp plugin install github:klondikemarlen/omp-verifier
```

```bash
omp plugin uninstall omp-verifier
```

Runtime generation handover requires Linux `flock` and storage for the installed verification providers and their dependency closure. See [runtime generations](docs/references/verifier-concepts-reference.md#runtime-generations) for activation, retention, and migration boundaries.

Start a fresh OMP process after installing or uninstalling. Upgrade from a version that installed the background advisor before uninstalling: on startup, Verifier removes its marked roster block and unchanged generated guidance. Independent advisors, custom guidance, and verification history are not removed.

**On-demand verification** is the default. `run` checks staged, unstaged and untracked files using their working copies. With no changes it checks the latest commit against its first parent (all added files for a root commit). No PR is needed. Use the same arguments after `/verifier run` in OMP.

If the OMP installation hasn't put `verifier` on your shell's `PATH`, use `node ~/.omp/agent/verifier/omp-verifier.mjs` in its place.

```bash
verifier run
verifier run latest
verifier run 0544a39
verifier run test/request-selection.test.js
verifier run --rule=marlens-rules:test-alignment test/request-selection.test.js
```

In interactive OMP, `/verifier run` always runs in the background. Keep working while progress appears in the editor. Verifier sends one display-only report without requesting an agent turn. Only `--model` authorizes Verifier to launch reviewers; otherwise new reviews remain pending. Project scripts still run their own tools. RPC and CLI callers wait for results.

```text
/verifier run --rule=marlens-rules:final-newlines
/verifier run --final-review --base <base-sha> --pull-request <url> --target-branch main --model auto
```

The second command reviews cumulative delivery changes, not just the tip. One background run can be active per session. Wait for it or use `/verifier cancel`, then repeat the command to reuse valid work. Switching sessions stops the run.

**Repository cleanup:** Start with one rule. Use `--repo` for the whole checkout or name a directory for its subtree. Both select Git-tracked files using their working contents, not untracked files or a commit snapshot.

```bash
verifier run --repo --rule=marlens-rules:final-newlines
verifier run test/ --rule=marlens-rules:test-alignment
verifier run src/ --tier quality --model advisor
```

Scripts run first. File reviews proceed one rule at a time, with separate evidence for each file. A provider may instead check a set of files or the repository once. The report identifies the selection, not a guarantee that a tool inspected every file. Comparison-only rules need a commit. This is not final PR evidence.

Without `--model`, new model requests stay pending. Adding it can dispatch a review for **each matching file per eligible rule**. Stop with Ctrl+C in the terminal. Repeat the same command to reuse valid work, or add `--fresh`. Interactive collection runs show live progress and a text summary; use `--reporter json` for individual results and request handles. Piped output defaults to JSON.

Use a unique local commit hash (at least four hex digits). Prefix a file called `latest` or a hash-like name with `./`. File targets are regular files inside this checkout. Rules can use related files for context without making them targets. A different commit, or an explicit commit in a dirty checkout, runs in a temporary checkout without untracked dependencies. If a tool is missing, use a clean checkout with the project's dependencies installed. To finish a model check in a temporary checkout, supply `--model` during the run; a pending request cannot outlive that checkout.

**Automatic can send source to models and spend tokens at every tier, including Budget.** `/verifier mode automatic --allow-project-tools` enables both project tools and model checks after eligible edits across your OMP profile. Tools can execute project configuration and plugins. Use `/verifier mode manual` to stop both without changing your tier. The same commands work in the CLI.

Every tier runs matching draft scripts with their declared timeouts. The tier selects model rules, which run in turn using their configured OMP roles. This feedback never replaces required delivery reviews.

If a check hits a limit, use the `/verifier expand <code>` shown in its report to approve the stated increase once. Ignore it to leave the check blocked. The code belongs to that OMP session and checkout, not the standalone CLI. See [Automatic edit feedback](docs/references/verifier-concepts-reference.md#automatic-edit-feedback) for costs and when a fresh edit is needed.

A newer change supersedes checks still in flight. The editor widget shows progress only. Failures and blockers appear in the transcript with a short preview; use OMP's tool-output expansion (Ctrl+O by default) for the full report. Clean runs add nothing to the transcript. Automatic feedback does not satisfy project-required reviews.

## Read retained findings

A Verifier findings note groups the completed check results by PR or MR and affected location. The native Advisor's note/blocker count is separate from the Verifier's count of checks and attributed findings. Each judgment stays linked to its check; a provider that emits only prose is shown as a check-level result, not as a guessed measurement or source location.

The note is a preview. Before quoting evidence or repairing a finding, open the report with the installed coordinator and the note's full 64-character lowercase hexadecimal report ID. Use the stored check result, not a quotation copied into the note. For delivery findings, match the checkout and current PR/MR target, base and head. If the report is unavailable or does not match, obtain current check evidence instead. Reading a report does not rerun verification.

```sh
node "<agent-dir>/verifier/omp-verifier.mjs" report show <report-id> --reporter text
node "<agent-dir>/verifier/omp-verifier.mjs" report show <report-id> --reporter json
node "<agent-dir>/verifier/omp-verifier.mjs" report show <report-id> --evidence 1
```

`--evidence` writes one check's literal retained evidence, with no added whitespace. Its one-based check number is shown in the text detail view. Retrieval reads the same OMP profile's owner-only report, does not run any check or require the original checkout, and does not certify current code. If the report is missing or has changed, retrieval fails rather than falling back to a recent check. A historical compact findings note can still link to its exact retained report.

## Preview verifier findings

Run `/verifier demo` in an interactive OMP terminal to preview the automatic report. Press **Tab** for the on-demand report with the same sample results. **Escape** or **Enter** returns to the editor. No checks run or verdicts are saved.

## Commands

```text
/verifier
/verifier status
/verifier status --details
/verifier status --usage
/verifier run
/verifier run [latest|<commit-hash>|<file-path>|<directory>|--repo] [--rule <check-id>] [--tier <tier>]
/verifier checks
/verifier mode
/verifier mode manual
/verifier mode automatic [--allow-project-tools]
/verifier tier [budget|balanced|quality]
/verifier timings [<run-id|full-head-sha>]
/verifier demo
/verifier generation
/verifier generation prepare
/verifier generation activate <generation-id>
/verifier generation status
/verifier generation collect
/verifier closeout prepare <declaration.json>
/verifier closeout verify <receipt.json>
/verifier closeout review <handoff-id>
```

`/verifier` and `/verifier status` show the shared mode and tier and whether Automatic applies here. Status does not say that any check ran or passed. OMP's LSP formatting and diagnostics are separate: a language server can rewrite a file during `write` or `edit`, while Verifier checks the project's existing formatter and linter without rewriting changed files, including changes made through Bash.

Use `/verifier status --details` for the loaded version and runtime generation. The loaded plugin and selected coordinator can have different versions. Type the start of a maintenance command (`timings`, `generation`, or `closeout`) to complete it.

Use `/verifier status --usage` to see how often each menu option was invoked across projects in your current OMP profile. The report separates bare `/verifier` from explicit `status` and shows when observation began. See [command usage](docs/references/verifier-concepts-reference.md#command-usage) for what counts and what stays private.

`/verifier checks` lists installed rule IDs. `run` selects all applicable rules within the effective tier; `--rule` narrows the selection to one ID. Executable checks must declare changed-file or changed-line support for commit review; an unsupported required check reports `BLOCKED`. Deterministic checks need no model. To finish a semantic check, pass `--model provider/model`. Without it, preparation returns a `PENDING` request, not a verdict.

Verifier includes `verifier:project-lint`, a bounded catalog for JavaScript/TypeScript (ESLint or Oxlint), Ruby (RuboCop), Go (golangci-lint), Python (Ruff or explicitly selected Pyflakes), and Shell (ShellCheck). It discovers existing project tooling before running it; missing or unsupported tooling is `BLOCKED`, actual lint violations are `FAIL`, and successful applicable commands are `PASS`. It never installs tools or creates lint configuration. See [project lint discovery and wrappers](docs/references/verifier-concepts-reference.md#project-lint-catalog) for supported signals, scope, and wrapper declarations.

Use the owning checkout and the [recorded PR base](#github-review-base) for GitHub, or the actual target branch as the base for a GitLab MR. Pass `--pull-request` and `--target-branch` when dispatching a semantic reviewer to bind it to the open delivery target and exact revisions. The proposed diff is the review target, not every file in the checkout. A check on a local working tree is not approval of the published head. Post-merge CI is independent.

Before removing a clean committed delivery worktree whose final review is still outstanding, prepare a [delivery handoff](docs/references/verifier-concepts-reference.md#delivery-handoff): `omp-verifier handoff prepare --base <actual-delivery-base>`. Preserve its returned path. The verifier can recover that exact source into a private detached checkout and run fresh checks after normal cleanup. Recovery is not approval; missing execution prerequisites still produce BLOCKED. Uncommitted work must remain in its original checkout.

Routine cleanup does not require a Verifier receipt. Use the project's normal safety checks for ownership, unmerged work, unique data, and active consumers. If resource verification is explicitly requested, use the separate [resource closeout check](docs/references/verifier-concepts-reference.md#resource-closeout). Skipping that check is not a PASS or permission to delete.

The installed Verifier package supplies its own lint manifest; additional plugins may supply other checks. In an isolated package directory with no compatible manifests, `/verifier checks` reports that no usable checks were found and `/verifier run` reports `BLOCKED`. Installed but inapplicable checks return `N/A` for `run`; that is not a verdict. An applicable requirement whose provider is absent returns `BLOCKED` instead. Advisor setup and cleanup remain independent of the check surface.

A person or an agent can run the same checks. Use `run --rule=provider:id` to select one rule, `automatic` to select by change scope, or `assess` to finish an existing request without preparing another one. To name the worker explicitly, pass `--model provider/model`. Use `--handoff '…'` to include the accepted task or authorized runtime proof when the standard needs it. The CLI returns the coordinator result, not the worker's final message. Use the default JSON for automation, `--reporter text` for the terminal, or `/verifier run … --model provider/model` for an OMP report.

Use `--model auto` with `run`, `automatic` or `assess` to select a starting reviewer per rule. A low-cost rule uses `modelRoles.tiny`, medium uses `modelRoles.smol`, and high or unclassified uses `modelRoles.advisor`. Quality includes all three without upgrading cheaper rules. Missing or invalid bindings block that review. To compare a specific worker, use `run --fresh --rule=provider:id --model provider/model` instead. This does not save an override.

For a retained one-shot verdict, `diagnostics` lists responding models, including fallbacks. Error and aborted responses don't count.

`--model` selects the **starting** reviewer. If OMP retries through your configured `retry.fallbackChains`, the next provider may receive the review evidence. Set `retry.modelFallback` to `false` in OMP to prevent switching. Automatic after-edit checks stay on their selected model.

Use `verifier tier budget`, `verifier tier balanced`, or `verifier tier quality` to save the profile-wide tier for `run` and after-edit feedback. `verifier tier` shows the saved choice, which defaults to Balanced. The same commands are available as `omp-verifier tier` and `/verifier tier`. Changing the tier does not change mode, start checks, or use model tokens. `verifier run --tier quality` works in either mode and overrides the tier for that run only. Explicit delivery selection through the `automatic` CLI command, including `--final-review`, does not use the shared tier.

Tiers are cumulative. A rule's minimum capability doesn't require a particular provider.

- `budget`: applicable scripts, including formatting and lint, plus low-cost rules suitable for a tiny model.
- `balanced`: adds medium-cost rules suitable for a small model.
- `quality`: adds high-cost and unclassified model rules. `run` allows 64,000 source bytes unless `--max-source-bytes` is supplied.

`verifier:project-format` checks files with the checkout's own Prettier 3, declared in its root `package.json`. It uses Prettier's native configuration formats, overrides, and configured plugins, with the root `.prettierignore` and `.gitignore`. It does not apply configuration discovered above the checkout. It does not install a formatter or run a project’s write script. Formatting differences are `FAIL` even when lint passes. No applicable formatter or file is `N/A` in Budget. A Prettier configuration file in the selected file's directory or an ancestor within the checkout, or a root `package.json` Prettier configuration, makes a missing root declaration `BLOCKED`. A missing declared installation, a configuration or plugin that cannot load, or an exceeded check limit is also `BLOCKED`, not a pass. Other formatting tools are not yet supported.

Tip reviews check committed hunks. File-wide checks such as project lint do not qualify. Project requirements remain obligations, not optional advice.

Use `run --tier quality` for a deliberate deeper review, or select a rule with `--rule=provider:id`. For a final PR or automated merge, use `automatic --base <actual-PR-base> --final-review` to review the cumulative change. Neither a skipped check nor an earlier tip result satisfies that gate.

`checks --reporter json` exposes provider hints. `recommendedUse` is informational. Model rules use `cost: "low"`, `"medium"` or `"high"`; other values count as unclassified. Script cost does not set a model tier. On demand, `run` prepares model requests without inference unless you pass `--model`. A deferred check is not a pass.

```text
omp-verifier checks
verifier run [latest|<commit-hash>|<file-path>] [--rule <check-id>] [--tier <tier>] [--model <provider/model>] [--max-source-bytes <bytes>]
omp-verifier assess <request-file> --model <provider/model> [--pull-request <url> --target-branch <branch>]
omp-verifier automatic [--progress] [--full] [--base <actual-PR-base>] [--github-pr <url>] [<changed-path>...] [--whole-file <cleanup-path>...] [--max-source-bytes <bytes>]
omp-verifier automatic --base <actual-PR-base> --final-review --github-pr <url> --target-branch <name> --model <provider/model>
omp-verifier lint --budget-ms <milliseconds> <changed-path>... [--reporter json|text] [--failures-only]
omp-verifier review <request-file> [--continue|--batch <index>] [--max-context-paths <30-256>] [--context <path[#Lstart-Lend]>...] [--surrounding <side:path#Lline>...] [--supporting-range <path#Lstart-Lend>...] [--caller-context <path[#Lstart-Lend]>...] [--external-context <pinned-source-URL[#Lstart-Lend]>...] [--remove-context <retained-selector>...] [--reporter json|text] [--page <index>]
omp-verifier evaluate <request-file> --assessment <JSON|->
omp-verifier diagnostics <request-file> [--reporter json|text]
omp-verifier report show <report-id> [--reporter json|text] [--evidence <check-number>]
omp-verifier closeout prepare <declaration.json>
omp-verifier closeout verify <receipt.json> [--reporter json|text] [--failures-only]
omp-verifier closeout review <handoff-id> [--reporter json|text] [--failures-only]
omp-verifier automatic --closeout <receipt.json> [<changed-path>...]
```

Use `omp-verifier --help` for the command list and `omp-verifier <command> --help` for its options. Lifecycle groups also provide action help, such as `omp-verifier handoff prepare --help`. Help exits `0` without running checks. Options belong to their command: irrelevant flags, extra arguments, and invalid combinations are rejected before execution.

For an on-demand run, `/verifier run` and `run --reporter text` list checks first, then actionable details, outcome totals, and elapsed time. OMP uses your theme. The terminal CLI colors failures red, blockers yellow and passes green. Set `NO_COLOR=1` or redirect output for plain text. A single pending semantic request still opens its evidence page directly.

When your agent runs `verifier run` through Bash, the full results stay in the command output. The expandable **Verifier · On demand** report highlights failures, blockers, pending and superseded checks. Press **Ctrl+O** for details. Explicit `/verifier run` shows its own report, including successful results.

The next prompt includes automatic findings that are ready when OMP builds the model context, provided the checked files, revision and tier still match. OMP does not wait for unfinished checks. Findings do not start a turn or authorize repairs.

To start a new single-file Quality review yourself, use `/verifier run --tier quality --model advisor src/example.js`. This uses the configured reviewer for applicable model checks and leaves your saved tier alone. Outside the interactive session, use the CLI output. If the session disconnects or the report is too large for the native card, the original tool output remains the source of results.

Check the installed version with `/verifier status --details`. The fourth verdict (`ERROR`) applies to Verifier 1.98.0 and later only. Earlier versions can report execution failures as `BLOCKED`.

JSON remains the default reporter; `--reporter json` selects it explicitly. `checks` writes `{ "checks": [...], "blockedResults": [...] }`; discovery never executes entries. `run`, `automatic`, and `evaluate` write result arrays and support `--reporter text` and `--failures-only`. Failure-only output retains `PENDING` and `SUPERSEDED` results needed for recovery, as well as final `FAIL`/`BLOCKED`/`ERROR`; successful results are omitted.

Final `FAIL`/`BLOCKED`/`ERROR` results exit `1`. A scoped executable result invalidated by a source change also exits `1`: `SUPERSEDED` means rerun, not a current defect. Invocation errors exit `2`. Otherwise successful execution exits `0`, including semantic preparation, retrieval, and missing-page recovery. Exit `0` alone is not PASS. `evaluate --assessment -` reads literal JSON from stdin. Named verification shares its runner with `/verifier run`; the generated prompt uses the installed CLI's absolute path rather than requiring it on `PATH`.

Use `review <request-file> --reporter text` to inspect a semantic request. Follow its page-footer commands until the complete scope has been reviewed and assessed; retrieval success alone is not PASS. The [semantic protocol reference](docs/references/verifier-concepts-reference.md#agentic-standards-contract) owns page delivery, request identity, recovery, and citation details.

To see why a semantic review is still pending, use `diagnostics <request-file>`. It reports source-free progress and measured coordinator time without reading pages on the reviewer's behalf or approving the source. The [diagnostics contract](docs/references/verifier-concepts-reference.md#review-diagnostics) explains timing limits and cached terminal status.

Use `automatic --progress` to follow checks while you work. A scoped executable finding can appear before the remaining checks finish. Interim feedback is not release approval. If the checked files change, rerun the check for the new contents; Verifier does not start replacement jobs on every save.

A quiet interval does not establish a hang. From the same directory, use `/verifier timings` to list runs or `/verifier timings <run-id>` to [explain a review wait](docs/references/verifier-concepts-reference.md#run-timings).

To compare one-shot reviewers by rule, run `omp-verifier timings --rules --reporter text` in the reviewed checkout. It reads retained attempts without dispatching a reviewer. Use the token coverage counts alongside the totals: an attempt with unavailable usage still contributes its duration and outcome.

For a commit, final review or explicit file, `review <request-file> --find-support 'loadConfig'` locates tracked paths and matching lines at the pinned HEAD. It does not change the request. Use `review <request-file> --supporting-range 'src/config.js#L12-L26'` to capture citable source. The reviewer can do both without asking you for line numbers.

A one-shot semantic reviewer can add supporting evidence and continue on the new request in the same session, up to four renewals. Once that worker has received the complete prior packet, a renewal sends changed sections and identifies retained or removed sections. A new worker or an incomplete delivery gets the full packet. Only an assessment of the latest complete evidence counts.

After a cancellation, rerun the same `automatic`, `run`, `lint`, or `handoff check` command in the same checkout. Verifier restores completed work; the check or lint group that was still running starts again. Use `--fresh` if an external input changed. See [interrupted verification](docs/references/verifier-concepts-reference.md#interrupted-verification) for the reuse boundaries.

For commit and final PR reviews, pass `--external-context 'https://raw.githubusercontent.com/<owner>/<repo>/<full-commit>/<path>#Lstart-Lend'` for each required public dependency excerpt. Use the applicable generation's current request on the verified base and head. An admitted excerpt is supporting evidence, not a finding target or a verdict.

Private dependencies already available in a local Git checkout can use `--external-context 'git+file:///absolute/repository?revision=<full-commit>&path=<file>#Lstart-Lend'`. Select only material evidence within the task's existing permissions; no new approval prompt or grant file is required. The [external evidence contract](docs/references/verifier-concepts-reference.md#agentic-standards-contract) explains provenance, limits, recovery, and private-output handling.

When required evidence exhausts the aggregate capture budget, opt in once with `review <request-file> --continue --reporter text`. This renews the complete obligation into bounded batches. Follow every page and submit cited checkpoints, then one final cross-batch assessment. Use `review <current-request-file> --batch <index> --reporter text [--page <index>]` to reinspect source. Do not repeat `--continue`: it discards saved progress.

After an accepted checkpoint, use `assess <current-request-file> --model <provider/model>` in the owning checkout to continue with a fresh one-shot reviewer. For an open PR or MR, include `--pull-request <PR-or-MR-URL> --target-branch <branch>`. See [checkpoint recovery, limits and freshness](docs/references/verifier-concepts-reference.md#bounded-semantic-continuation).

For an explicitly authorized one-off larger changed-source capture, start `automatic` or `run` with `--max-source-bytes`; see the [capture-limit contract](docs/references/verifier-concepts-reference.md#agentic-standards-contract) for supported bounds and request-local behavior.

A longer timeout is not permission to check more source. Keep the same scope when retrying a verification; run independently required release checks through the project’s documented commands.

### GitHub review base

For a GitHub PR, use the **recorded PR base** (`base.sha`) for both tip and cumulative reviews. The target branch can advance without changing this SHA. From the owning checkout at the published head, set `PR_URL` to the open PR URL and fetch the target repository (`origin` below):

```sh
base=$(gh pr view "$PR_URL" --json baseRefOid --jq .baseRefOid) &&
  git fetch origin "$base" &&
  omp-verifier automatic --base "$base" --final-review \
    --pull-request "$PR_URL" --target-branch main --model advisor \
    --progress --reporter text
```

For a tip review, omit `--final-review` and use `--github-pr "$PR_URL"` instead of `--pull-request "$PR_URL"`. Replace `main` with the intended target branch. If the recorded base changes, read it again and prepare a new review. A difference from `origin/main` alone does not require a rebase.

**PR verification targets changed files.** `--full` selects all applicable checks, not all files. If a verdict depends on unchanged code, request the relevant lines with `review <request> --supporting-range 'path#Lstart-Lend'`. A reviewer can use the pinned assertion that consumes a changed test case, for example, without auditing the entire test file. Supporting lines are not finding targets. Independent CI and project release checks remain separate.

## Verification manifests

An installed OMP plugin can opt in through `package.json`:

```json
{
  "omp": {
    "extensions": ["./omp-plugin/index.js"],
    "verifications": [
      {
        "id": "publisher:check-id",
        "label": "Human label",
        "description": "What the check proves",
        "entry": "./verifications/check-id.mjs",
        "pathTriggers": ["tests/**", "**/*.test.js"],
        "timeoutMs": 30000
      }
    ]
  }
}
```

For compatibility with Verifier before 1.98.0, emit only `PASS`, `FAIL` and `BLOCKED` as verdicts. The following four-verdict contract requires 1.98.0 or later.

Without `mode`, an entry is a package-relative `.mjs` module that writes one JSON result with `PASS`, `FAIL`, `BLOCKED`, or `ERROR`. Valid `FAIL`, `BLOCKED`, and `ERROR` results may exit nonzero when stderr is empty; the verifier preserves their summary, evidence, and next check. A `PASS` paired with a nonzero exit is `ERROR`, not successful verification. Targeted `run` and automatic checks receive `OMP_VERIFIER_CHANGED_PATHS` as a JSON array of matching project-relative paths. The package must expose an `omp.extensions` or `pi.extensions` entry; executable checks run without a shell in the active project directory. `pathTriggers` is an optional non-empty array of project-relative glob patterns. Invalid manifests, traversal, duplicate IDs and missing entries prevent execution (`BLOCKED`). If stdout or stderr exceeds the output cap, reduce the output and retry (`BLOCKED`). Timeouts, malformed output and other unsuccessful exits without a valid verdict are `ERROR`. Model-supplied executable paths are never accepted.

Use `BLOCKED` when a prerequisite is missing: name the tool, configuration or evidence to supply. Use `ERROR` when a check crashes, an available source cannot be captured, or a reviewer fails to finish. Give a safe reason and a `nextCheck` for recovery. Neither means the source is defective. Existing three-verdict providers keep their declared statuses; Verifier does not guess from their messages.

Before enabling automatic PR execution, read the [manifest contract](docs/references/verifier-concepts-reference.md#manifest-contract). A filename trigger selects a check; it does not prove the provider limits its execution or findings to the selected changes.

A deterministic entry may instead return `N/A` with a non-empty summary and exit `0` when it has no applicable work. The coordinator removes that non-verdict from manual and automatic result arrays; it is not `PASS`. A nonzero exit cannot hide behind `N/A`. Semantic assessments still require `PASS`, `FAIL`, `BLOCKED`, or `ERROR`.

`/verifier run` does not scan remote repositories or execute arbitrary `verify-*` files. Installed plugin code remains trusted; the manifest is a discovery convention, not a sandbox.

### Supplied standards verification

OMP Verifier 0.10.0 also accepts an explicit semantic contract instead of an executable entry:

```json
{
  "id": "marlens-rules:module-boundary-alignment",
  "label": "Module Boundary Alignment",
  "description": "Evaluates changed modules against the accepted module-boundary standard.",
  "mode": "agentic",
  "contract": "./verifications/module-boundary-alignment.json",
  "pathTriggers": ["**/*.js", "**/*.ts"]
}
```

The provider supplies the versioned standard/source, quality standard, required context, and rubric. The existing verifier model judges that declared contract against captured changed code, caller/sibling context, and project guidance; it does not substitute file-size metrics or generic review. See the [semantic contract and assessment protocol](docs/references/verifier-concepts-reference.md#agentic-standards-contract) for the schema, evidence limits, and planned versioned field migration. Version 1 still requires the `gold` wire field; visible terminology does not rename installed contracts.

The on-demand reviewer assesses the complete current scope against the provider's supplied rubric. Recoverable evidence gaps remain pending work; source size or an incomplete excerpt is not a quality verdict. A fresh assessment is required after correction.

If every semantic check is reading the same project manual, you can mark it as reference material in the repository-root `.omp-verifier.json`:

```json
{ "review": { "referenceGuides": ["README.md", "CONTRIBUTING.md"] } }
```

List exact paths to manuals reviewers should consult as needed, not instructions that govern every change. Reviewers can retrieve material sections with `review --context`; changes to the manual itself remain in scope. Projects without this setting need no migration.

See the [semantic protocol reference](docs/references/verifier-concepts-reference.md#agentic-standards-contract) for complete-source recovery, owning guidance, evidence limits, supersession, and source/citation validation. Native blocker delivery supports correction but is not a hard [completion gate](docs/references/verifier-concepts-reference.md#completion-boundary).

### Scoped requirements and automatic-check suppression

Use `.omp-verifier.json` at the Git root or beneath the affected subtree. Its `path` is relative to that file and must not match the entire project:

```json
{
  "requirements": [
    {
      "id": "marlens-rules:module-boundary-alignment",
      "path": "src/**"
    }
  ],
  "suppressions": [
    {
      "id": "publisher:check-id",
      "path": "legacy-tests/**",
      "reason": "The vendor fixture is intentionally outside this check's contract.",
      "expires": "2026-12-31"
    }
  ]
}
```

A requirement names a check ID and bounded path. It selects that check for matching current changes even without a manifest trigger; a missing required provider is observable `BLOCKED`. A valid bounded suppression may cover an installed or explicitly required ID, including an absent required provider; its reason remains visible as `SUPPRESSED`, never PASS. Suppressions require a non-empty reason; `expires` is optional, but invalid/expired entries and undeclared unknown IDs are `BLOCKED`. Paths are relative to the configuration file. A missing `.omp-verifier.json` has no effect.

## Development and release

Use Node `^20.19.0 || ^22.13.0 || >=24` for development (CI uses Node 22). After `npm ci --ignore-scripts`, run `npm run pre-pr` for fast feedback before opening or updating a PR. It runs this checkout’s two read-only Budget checks: Prettier on proposed files (including uncommitted changes) and full ESLint with zero allowed warnings. It does not install or enable an OMP advisor. Fetch the target branch first; the comparison defaults to `origin/main`. For a stacked PR, for example, use `PRE_PR_BASE=origin/parent-branch npm run pre-pr`. An unavailable base blocks the check.

`npm run release:check` includes that same step, followed by syntax checks and tests, so there is no need to run both commands back to back. Hosted CI uses the PR base commit, or the previous `main` commit on push.

For edits to `omp-plugin/semantic-*.js`, this checkout's [scoped requirement](.omp-verifier.json) selects the installed `marlens-rules:module-boundary-alignment` check even when optional checks are skipped. Review the touched implementation against the [module-boundary standard](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/blob/main/docs/references/module-boundary-reference.md#ownership-before-extraction): trace who owns discovery, admission and assessment, including the failure path. Passing lint or staying under a file-size ceiling does not answer that question. A missing standards provider is `BLOCKED`, not a pass.

Every release uses the same workflow:

1. Create or update an issue with acceptance criteria and learner coverage.
2. Work on an issue-named branch and open a linked draft pull request.
3. Self-review the complete PR diff.
4. Run focused QA plus `npm run release:check`.
   If you need lint evidence during an in-progress final review, run `omp-verifier lint --budget-ms <milliseconds> <changed-path>...` in the owning checkout. Use the existing lint budget and the PR's actual changed paths. Those paths select the applicable project lint command; the linter keeps its configured scope (here, `eslint .`). Do not run `automatic <changed-path>...` just for lint: it can replace pending semantic requests. Keep the existing cumulative review and its results separate from lint.
5. Record QA and self-review status in the PR; resolve actionable feedback.
6. Mark the PR ready only after required checks pass, then merge with a merge commit.
7. Fetch and prune, return to synchronized `main`, and delete only the merged agent-owned branch.
8. Run `npm run reinstall`, verify the installed version in a fresh OMP process, and exercise `/verifier` completion and the changed behavior.

For manual semantic review changes, run the installed coordinator against a pinned scope. Confirm the actual check, request, and accepted verdict; a worker's final message or a `PENDING` request is not a verdict. For automatic-check changes, use a fresh OMP process in an opted-in disposable checkout and observe failure, repair, and quiet no-change behavior. Keep installed-version and Tab completion evidence separate from the check verdict.

Do not claim publish or install without observed evidence.
