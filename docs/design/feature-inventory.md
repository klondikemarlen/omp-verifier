# OMP Verifier feature inventory

## Run checks

In OMP, use `/verifier run`. In a terminal, use `verifier run` with the same arguments. If `verifier` isn't on your PATH, use the [installed Node launcher](../references/verifier-concepts-reference.md#runtime-generations) with the same arguments.

```bash
verifier run                         # Uncommitted changes; latest commit if clean
verifier run latest                  # Ignore drafts and check HEAD
verifier run 0544a39                 # Example: check this commit if present locally
verifier run test/request-selection.test.js
verifier run --rule=marlens-rules:test-alignment test/request-selection.test.js
```

```text
/verifier run
/verifier run --rule=verifier:project-format "src/my file.js"
/verifier checks
/verifier status
```

- **Default:** All applicable rules within the selected tier. `--rule` narrows the run to one ID from `checks`.
- **Draft:** Staged, unstaged and untracked files, using their current contents. `--worktree` prevents fallback to the latest commit.
- **Commit:** Compare with its first parent. Older commits and explicit commits in a dirty checkout use a temporary checkout without your untracked dependencies. Missing tools can block checks.
- **File:** Review one file, even if unchanged. Rules can read callers, siblings and project guidance without turning those files into additional review targets.
- **Full PR:** A separate, explicit review against the target branch. A commit check doesn't cover the whole PR.

## What runs

One mode and one tier apply across projects in your OMP profile. **Manual + Balanced** is the default. Manual runs checks only on request; Automatic also checks eligible edits. Use `verifier mode automatic --allow-project-tools` to enable it, `verifier mode manual` to turn it off, and `verifier tier` to show or change the tier. These commands also work as `/verifier mode` and `/verifier tier` in OMP.

- **Budget:** Fast checks without a model, including project formatting and lint where available. Neither rewrites files.
- **Balanced:** More applicable checks. In Automatic, this adds bounded file checks; sending source for an automatic model review requires separate consent.
- **Quality:** Deeper on-demand checks. Try `verifier run --tier quality` in either mode without changing the saved tier. To save Quality, switch to Manual first. A prepared model review is pending until assessed.
- **Project policy:** Require or skip checks by path. Profile settings control automatic mode and model sharing.

## How rules work

Verifier supplies the runner and project tools. [MSSRT](https://github.com/klondikemarlen/marlens-skills-rules-and-tools) supplies standards and checks. Both interfaces use the same core.

- **Executable rule:** An installed plugin declares its ID, label, description, file patterns, scope and script in `package.json` under `omp.verifications`. Prefer this for anything code can decide.
- **Model rule:** A versioned JSON contract names the standard, source, required context and questions to answer. Verifier validates it and gathers evidence. No second YAML format is needed.
- **Examples:** [Executable manifest](../references/verifier-concepts-reference.md#manifest-contract) · [Model contract](../references/verifier-concepts-reference.md#agentic-standards-contract)

## Results and other features

- **Reports:** PASS, FAIL or BLOCKED with evidence. Pending, skipped and waived aren't passes. Expand automatic findings with Ctrl+O. Use `--reporter text` or `--reporter json` in the CLI.
- **History:** Inspect saved findings, timing and recorded token usage. Resume interrupted work or use `--fresh`.
- **Setup:** `status`, `checks`, `demo` and `status --usage` show configuration, installed rules, sample output and usage counts. OMP owns plugin install and uninstall.
- **Advanced:** Preserve active reviews across upgrades, hand off a checkout or verify declared resource cleanup.

The old advisor and daily model cap are gone. [File-by-file repository audits](https://github.com/klondikemarlen/omp-verifier/issues/538) are proposed, not shipped.

---

## Full feature spec — Verifier 1.76.0

This inventory describes what exists, not what should change. Each bold ID identifies a separate feature decision. When proposing a change, cite the ID and optionally annotate it with **keep**, **change**, **delete**, or **move**. Annotations do not change runtime settings.

Example: `Change A2 — run after commits instead of edits. Delete U5 — I don't use the demo.`

**Start here:** [Running checks](#r--running-checks) · [Automatic feedback](#a--automatic-feedback) · [Tiers](#t--tiers) · [Interface](#u--interface-and-output) · [Project tools](#p--project-tools) · [Installed rules](#m--mssrt-rules)

**Advanced:** [Rule system](#s--rule-system) · [PR review](#d--delivery-review) · [Model review](#v--model-review) · [Evidence](#e--evidence-and-context) · [Recovery](#c--continuation-and-recovery) · [History](#h--history-and-diagnostics) · [Upgrades](#g--installation-and-upgrades) · [Worktrees](#w--worktree-handoff) · [Cleanup](#x--resource-closeout)

### R — Running checks

- **R1 · Smart default.** `run` checks uncommitted changes first. With a clean tree it checks the latest commit. No PR needed.
- **R2 · Draft only.** `run --worktree` never falls back to a commit. Staged and unstaged edits use the current file, not an index-only snapshot. Untracked files count.
- **R3 · Latest commit.** `run latest` compares HEAD with its first parent, or with an empty tree for the first commit.
- **R4 · Historical commit.** `run 0544a39` accepts a unique local commit hash of at least four hex digits. Not a branch or arbitrary Git expression.
- **R5 · Snapshot isolation.** An older commit or explicit commit in a dirty checkout runs in a temporary checkout. It leaves your files alone and doesn't copy ignored dependencies. A model review must finish there before cleanup.
- **R6 · One file.** `run "src/my file.js"` selects a regular file inside the checkout, even if unchanged. No symlinks. Use `./latest` or `./abcd` to disambiguate filenames.
- **R7 · All applicable rules.** With no rule named, match installed checks to the target, tier and project policy. This isn't an audit of every file.
- **R8 · One rule.** `run --rule=verifier:project-format README.md` narrows selection. A missing rule is blocked; a rule that doesn't apply isn't a pass.
- **R9 · Older named-check interface.** CLI `verify [check-id...]` and positional IDs such as `/verifier run publisher:check` support older callers. These can use the provider's own manual scope. Balanced accepts at most one named check.
- **R10 · Shared entrypoints.** `verifier` and `omp-verifier` are CLI names. `/verifier run` delegates to the same command. The installed Node launcher works without either name on PATH. Maintenance menus differ.

### A — Automatic feedback

- **A1 · Global switch.** `mode automatic --allow-project-tools` opts the OMP profile into running project tools. Repeating `mode automatic` when already enabled leaves settings unchanged. `mode manual` turns automatic checks off without changing the tier. Changes apply on the next turn in sessions running this version.
- **A2 · Trigger after editing.** Compare Git state before and after an eligible interactive OMP turn, including edits through Bash. Not a Git hook or a continuous file watcher.
- **A3 · Eligibility.** Skip unsupported sessions, subagents and directories outside Git. Bound automatic selection to 256 paths. A profile setting isn't proof a particular turn was checked.
- **A4 · Nonblocking execution.** Let the next turn proceed, combine overlapping edits and discard obsolete work. Session changes and shutdown clear pending work.
- **A5 · Live progress.** Show current activity in an OMP widget. Routine success stays quiet.
- **A6 · Expandable findings.** Publish failures and blockers to the transcript. Ctrl+O expands the evidence. A finding doesn't itself start a repair turn.
- **A7 · Optional model sharing.** With Balanced selected, `mode automatic --allow-project-tools --allow-model-review` separately permits sending bounded source evidence. Switching to Budget or Manual revokes this permission; a later switch does not restore it.
- **A8 · Lightweight model pass.** At most one applicable low-cost rule per eligible run, using OMP's `smol` role without tools. No arbitrary daily quota.
- **A9 · Automatic worker limits.** 24,000 bytes of evidence, 8,000 bytes of answer and 60 seconds. Missing evidence or an invalid response blocks the check rather than establishing a defect.
- **A10 · Consent and freshness.** Recheck permission and source before sending evidence. Cancel superseded model work and don't publish stale results as current.

### T — Tiers

**Mode decides when checks start** (A1). Manual waits for `run`. Automatic also checks after eligible edits. You can use `run` in either mode.

**Tier decides which checks are eligible.** There are three tiers:

- **T3 · Budget.** Low-cost executable checks. No model calls.
- **T4 · Balanced.** Adds medium-cost rules and unlabeled executable checks. Unlabeled model rules need Quality. Older `verify` defers optional model checks unless named.
- **T5 · Quality.** Allows every cost class. Available only on request. Defaults to 64,000 bytes of changed source. Quality can be saved only in Manual. Selecting it alone doesn't launch a model or select a whole PR.

**How the shared tier applies**

- **T1 · Global tier.** `tier` shows the saved choice. `tier budget`, `tier balanced` or `tier quality` changes the tier without starting checks or changing the mode. Defaults to Balanced. Automatic and saved Quality cannot be combined, regardless of which setting is changed first.
- **T2 · One-run override.** `run --tier quality` works in either mode and changes only that invocation.
- **T6 · After-edit selection.** Automatic uses the same tier as `run`. Budget checks formatting and lint. When upgrading from separate tiers, an active global Automatic tier becomes the shared tier; otherwise the former on-demand tier is used. Checkout-only opt-ins do not enable global Automatic.
- **T7 · After-edit additions.** With Automatic enabled, Balanced adds bounded file checks and, with separate consent (A7), one lightweight model review (A8).

### U — Interface and output

- **U1 · Status.** `/verifier` or `/verifier status` shows the shared profile mode and tier, and whether Automatic applies here. Not a verdict.
- **U2 · Setup details.** `/verifier status --details` shows loaded plugin version and runtime generation. They can differ.
- **U3 · Rule catalog.** `checks` lists installed IDs, descriptions and discovery problems without running rules. JSON exposes selection metadata.
- **U4 · Command discovery.** OMP Tab completion for commands, targets and options. CLI `--help` also works on subcommands. Invalid combinations are rejected.
- **U5 · Demo.** `/verifier demo` previews sample failure and blocker cards. Tab switches examples; Escape or Enter closes. No checks or saved verdicts.
- **U6 · Human report.** OMP notification or CLI `--reporter text`: target, check rows, details, totals and duration. A lone pending model request can open its first evidence page instead.
- **U7 · Machine report.** CLI JSON by default or `--reporter json`. Preserve check IDs, scope, evidence and next actions for automation.
- **U8 · Failure filter.** `--failures-only` omits successes but retains failures, blockers, pending and superseded results where supported.
- **U9 · Progressive CLI output.** `automatic --progress` sends transitions and provisional findings to stderr, including through a pipe. Interactive terminals can show progress by default.
- **U10 · Verdicts.** PASS means the check succeeded, FAIL means a demonstrated violation, BLOCKED means missing evidence or a failed prerequisite.
- **U11 · Non-verdict states.** PENDING awaits assessment; SUPERSEDED means obsolete; SUPPRESSED means skipped; WAIVED records authorization; N/A means inapplicable. None is approval.
- **U12 · Exit codes.** Invocation errors use 2; final failures, blockers and invalidated executable results use 1. Exit 0 can mean successful preparation or retrieval, not just PASS.

### P — Project tools

- **P1 · Project Formatting** (`verifier:project-format`). Compare selected files with project-installed Prettier 3. Report differences without writing. No formatter may mean N/A; broken declared setup is blocked.
- **P2 · Formatter configuration.** Respect native Prettier config formats, overrides, plugins and root ignore files. Don't use configuration above the checkout.
- **P3 · Project Lint** (`verifier:project-lint`). Discover existing project tools, scripts and configuration. Prefer project installations. No downloading tools or inventing configuration.
- **P4 · JavaScript and TypeScript.** ESLint or Oxlint.
- **P5 · Ruby.** RuboCop.
- **P6 · Go.** golangci-lint.
- **P7 · Python.** Ruff or explicitly selected Pyflakes.
- **P8 · Shell.** ShellCheck.
- **P9 · Project bindings.** `.omp-verifier.json` can select a supported tool and its invocation rather than relying on discovery.
- **P10 · Development wrappers.** Run through a declared project wrapper, including compatible npm scripts. Don't guess wrapper arguments or silently bypass a required environment.
- **P11 · File targeting.** Pass exact selected files where the tool allows. Don't pretend that appending filenames to a whole-project command narrows it. File lint is not hunk-only PR proof.
- **P12 · Standalone lint.** CLI `lint --budget-ms 100000 src/example.js` runs lint independently. An explicit time budget doesn't widen the source scope.

### M — MSSRT rules

These are **provider decisions**, not built-in Verifier policies. IDs below omit the `marlens-rules:` prefix. This list describes the MSSRT 5.39.3 manifest. Use `verifier checks` to see what is installed in the current profile. Listing a rule doesn't guarantee it runs on every target. For example, Test Alignment can run against one file but lacks a declared commit execution scope in that manifest.

**Executable — no model**

- **M1 · `no-envrc-example`.** Detect a tracked root `.envrc.example` in the relevant Git state.
- **M2 · `vue-template-roots`.** Check reusable Vue components for multiple compiled root groups, respecting declared page exceptions.
- **M3 · `final-newlines`.** Flag nonempty text files missing the closing newline.
- **M4 · `no-oversized-source-files`.** Enforce a configurable source-file line limit.
- **M5 · `default-function-exports`.** Check the named-function and matching default-export pattern on applicable paths.
- **M6 · `barrel-only-indexes`.** Keep library indexes for exports rather than implementations, with entrypoint exceptions.
- **M7 · `typescript-runtime-entrypoints`.** Run configured finite TypeScript commands to detect declaration-loading mismatches.
- **M8 · `test-alignment`.** Check JS/TS test naming, structure and stricter local requirements.

**Model judgment**

- **M9 · `test-assertion-focus`.** Do assertions prove the intended behavior?
- **M10 · `test-fixture-api-alignment`.** Does setup use real fixture APIs and put scenario-specific details in the right place?
- **M11 · `module-boundary-alignment`.** Do module boundaries own meaningful responsibilities?
- **M12 · `documentation-purpose-alignment`.** Does documentation serve its reader, belong here and agree with the code?
- **M13 · `configuration-intent-alignment`.** Do YAML and selected JSON changes match stated intent?
- **M14 · `scoped-readability`.** Check ordering, object layout, evaluation and ownership of operation completion.

### S — Rule system

- **S1 · Provider discovery.** Read installed plugin declarations in `package.json` → `omp.verifications`. Validate identities, paths and entries. Duplicate IDs or broken manifests produce discovery blockers.
- **S2 · Executable contract.** Run a trusted package-relative `.mjs` entry without a shell in the project. Validate one JSON result, exit status, time and output limits. Installed code is not sandboxed.
- **S3 · Model contract.** Version 1 JSON identifies `standardId`, maintained `source`, quality standard (`gold`), `requiredContext` and `rubric`. Validate the source, heading and contract before assessment.
- **S4 · Path triggers.** Project-relative globs decide when a rule applies. Matching a filename doesn't prove the provider limits its findings to that file.
- **S5 · Execution scope.** `changed-files` receives paths; `changed-lines` receives revision and range information for committed hunks. Unsupported optional commit checks are suppressed, required ones blocked.
- **S6 · Cost labels.** Providers declare low, medium or high. Unknown costs are treated as unlabeled, not assumed cheap.
- **S7 · Usage hints.** `recommendedUse: manual` defers optional routine tip selection. `routine` doesn't bypass cost, timeout or scope restrictions.
- **S8 · Project requirements.** Require a rule on bounded paths even without a provider trigger. Missing required providers block. Automatic edit feedback doesn't settle requirements.
- **S9 · Project suppressions.** Skip a named rule for bounded paths with a reason. Keep the skip visible and still check other applicable paths.
- **S10 · Reference guides.** Designate project manuals for selective consultation without loading every guide into every review.
- **S11 · Legacy request intent.** `--request` validates retained host intent handles. The current plugin doesn't manufacture new handles from prompts.
- **S12 · Scoped waivers.** A valid retained authorization may waive an individual gate or permitted whole run. It doesn't create a PASS.

### D — Delivery review

The CLI command `automatic` selects checks by change scope. It is separate from the profile's after-edit switch.

- **D1 · Explicit path selection.** `automatic <paths...>` or `automatic --worktree` selects applicable rules without a PR.
- **D2 · Routine tip.** `automatic --base <ref>` considers the latest commit's hunks within the delivery. Favor low-cost executable checks with timeouts up to two minutes.
- **D3 · Final review.** `--final-review` compares cumulative changes from the merge base to the head. A tip result cannot replace it.
- **D4 · Expanded selection.** `--full` requests all applicable rules without changing the comparison. Requires a valid request handle.
- **D5 · Whole-file exceptions.** `--whole-file` includes unchanged lines in explicitly selected PR files for cleanup. Doesn't admit unrelated files.
- **D6 · GitHub binding.** Match the open PR, target branch, base and head. `--github-pr` and `--target-branch` identify the intended tip.
- **D7 · GitLab binding.** `--pull-request` and `--target-branch` also support checking an open GitLab MR for one-shot assessment.
- **D8 · Viewed-file skip.** On a confirmed GitHub tip, skip optional paths marked viewed when the list is complete. Required and final review still apply.
- **D9 · Change attribution.** Track renames, removed lines and before/after coordinates. A nearby unchanged line isn't automatically eligible for a finding.
- **D10 · Prior test evidence.** After changelog-only fixes, matching prior assertion or fixture reviews can inform a new final assessment without approving the new head.

### V — Model review

- **V1 · Prepare without inference.** Save an applicable semantic request with its standard, scope and captured evidence. PENDING means no accepted verdict yet.
- **V2 · One-shot dispatch.** `run --model provider/model` or `assess <request> --model provider/model` launches a separate OMP reviewer. The latter finishes an existing request.
- **V3 · Model selection.** Exact selector with optional effort, or `--model advisor` to resolve the configured role. That role name doesn't start a background advisor. The worker disables automatic fallback.
- **V4 · Task handoff.** `--handoff` passes task scope or authorized runtime proof to the model. This is text, not the checkout preservation feature below.
- **V5 · Worker isolation.** Restrict the one-shot reviewer to its assigned review flow, Bash and the selected model. Prevent subagent launches. Bash access is not an OS sandbox.
- **V6 · Manual assessment.** `evaluate <request> --assessment -` reads a structured judgment from stdin. Inline JSON also works. The coordinator decides whether to accept it.
- **V7 · Citation validation.** Check request identity, source paths, line numbers, quotes and finding eligibility. An unchanged-context regression must identify the selected change that introduced it.
- **V8 · Exclusive ownership.** Prevent two assessors from claiming the same request concurrently. A busy reviewer isn't a second completed check.

### E — Evidence and context

- **E1 · Required context.** File review can capture the selected source, likely callers, siblings and project instructions. Caller discovery is heuristic, not a complete call graph.
- **E2 · Hunk evidence.** Committed review captures changed and removed lines. A PR doesn't automatically send every file or every caller.
- **E3 · Additional files.** `review --context` adds a file or range in manual review, or related pinned changed hunks in delivery review.
- **E4 · Caller evidence.** `--caller-context` supplies known runtime entrypoints that discovery missed where supported.
- **E5 · Nearby lines.** `--surrounding` retrieves up to three unchanged lines on either side of a selected changed or deleted line.
- **E6 · Distant lines.** `--supporting-range` retrieves exact lines from a tracked file at the pinned head, even if the file didn't change.
- **E7 · Public dependencies.** `--external-context` admits explicit commit-pinned raw GitHub evidence. Delivery reviews require line ranges.
- **E8 · Private dependencies.** Manual audits can use pinned committed files in an existing local Git repository via `git+file`. Local retrieval doesn't guarantee local inference.
- **E9 · Replace evidence.** `--remove-context` drops a retained selector. Renewing context replaces the request; old page receipts don't cover new inputs.
- **E10 · Capture controls.** `--max-source-bytes` and `--max-context-paths` adjust request-specific allowances. Missing required material is disclosed rather than silently counted as reviewed.
- **E11 · Finding boundary.** Supporting sources can explain a judgment without becoming independent review targets.

### C — Continuation and recovery

- **C1 · Evidence viewer.** `review <request> --reporter text --page 0` reads a numbered page with the next command. Page delivery isn't approval.
- **C2 · Resume reading.** `review --resume` returns the first undelivered page, or the last page if all were delivered.
- **C3 · Batched assessment.** `review --continue` restarts the complete obligation in smaller batches. `--batch` selects one. Checkpoints preserve assessed portions; a partial result isn't full coverage.
- **C4 · Same-worker renewal.** A one-shot worker can add supporting evidence through up to four renewals. Send changes only after complete prior delivery; otherwise send the full packet.
- **C5 · Exact result reuse.** Reuse completed matching evidence after integrity and freshness checks. A different delivery, standard or source requires new proof.
- **C6 · Interrupted commands.** Repeat the same invocation in the same directory to restore eligible completed executable checks and lint groups. Interrupted work restarts.
- **C7 · Force a rerun.** `--fresh` bypasses reusable work, for example after changing ignored dependencies. Previous results remain history.
- **C8 · Obsolete results.** Revalidate inputs before accepting results. Changed source can supersede a finding. Follow only confirmed successor requests.
- **C9 · Request lookup.** The installed launcher resolves an exact request UUID in its owning checkout across retained generations. Ambiguous or incomplete handles don't count as evidence.

### H — History and diagnostics

- **H1 · Saved findings.** `report show <id>` retrieves an immutable report without rerunning checks or needing the original checkout. It doesn't certify current source.
- **H2 · Literal evidence.** `report show <id> --evidence 1` returns one check's original evidence, numbered from one.
- **H3 · Report composition.** `report compose` combines retained results by delivery and location. Explicit capture mode can emit result IDs for automation.
- **H4 · Recent runs.** `timings` lists durations and outcomes for the current invocation directory. CLI `--limit` controls how many runs appear.
- **H5 · Explain waits.** `timings --explain <run-id-or-head>` compares repeated requests, renewals and observed waits. OMP accepts the ID after `timings`. This isn't an ETA.
- **H6 · Rule analytics.** `timings --rules` groups one-shot attempts, durations, retries, outcomes and observed token/cache use by rule. Missing usage isn't zero.
- **H7 · Analytics retention.** Per-profile SQLite separates checkouts and keeps 90 days of rule attempts. Recording prunes old attempts; ordinary run history is separate.
- **H8 · Request diagnostics.** `diagnostics <request>` reports progress, ownership, settlement, renewal history and packet costs without reading evidence pages. A held lease isn't proof of inference.
- **H9 · Menu usage.** `/verifier status --usage` reports profile-wide interactive command counts and observation start, not arguments, CLI calls, automatic checks or success rates.
- **H10 · Startup diagnostics.** OMP logs include Verifier callback durations to distinguish extension startup delays from other host work.

### G — Installation and upgrades

- **G1 · Install.** `omp plugin install github:klondikemarlen/omp-verifier`. Start a new OMP process to load it.
- **G2 · Uninstall.** `omp plugin uninstall omp-verifier`. OMP owns removal, not a second Verifier package manager.
- **G3 · Runtime snapshot.** `generation prepare` captures the coordinator, providers and dependencies together so an upgrade can't silently change a review in progress.
- **G4 · Activation.** `generation activate <id>` switches new work to a prepared snapshot. Existing requests stay bound to their original runtime.
- **G5 · Runtime status.** `generation status` identifies the active snapshot and versions.
- **G6 · Collection.** `generation collect` explicitly removes eligible inactive generations while protecting running or pending work.
- **G7 · Upgrade cleanup.** Remove only the retired managed advisor block and unchanged generated guidance. Leave independent advisors and custom guidance alone.

### W — Worktree handoff

Optional CLI feature for preserving committed source when the original checkout must go away before review finishes. Doesn't transfer uncommitted edits or install dependencies.

- **W1 · Pin delivery.** `handoff prepare --base <ref>` records the clean checkout, base, tip and changed paths and pins the commit.
- **W2 · Recover source.** `handoff recover` selects the matching original or reconstructs a private detached checkout if the original is absent.
- **W3 · Check recovered source.** `handoff check` verifies the recorded scope, not caller-supplied replacement paths. Missing prerequisites still block.
- **W4 · Release.** `handoff release` removes the owned clean recovery checkout and pin, not the original checkout.
- **W5 · Cancel.** `handoff cancel --reason` records explicit abandonment rather than claiming a verdict.

### X — Resource closeout

Optional, separate from source review. Verifier observes cleanup; it never authorizes or performs the deletion.

- **X1 · Baseline receipt.** `closeout prepare` records ownership, authorization, intended retention or absence, and resource identity before cleanup.
- **X2 · Files and directories.** Check absence or unchanged retained contents using fingerprints, with explicit support for larger inventories.
- **X3 · Git resources.** Check worktree registration, filesystem presence, local refs, remote refs and required delivery evidence.
- **X4 · Docker resources.** Check containers, volumes, networks and images against daemon, Compose and wrapper identity.
- **X5 · Post-cleanup check.** `closeout verify` compares fresh observations with the receipt. `automatic --closeout` can include this check alongside source checks.
- **X6 · Historical closeout lookup.** `closeout review` reads a prior handoff ID without launching a reviewer.

### Sources and scope

[README](../../README.md) · [Detailed contracts](../references/verifier-concepts-reference.md) · [CLI commands](../../bin/) · [MSSRT manifest](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/blob/main/package.json)

This inventory covers product behavior, compatibility paths and operator tools, not every internal helper or development script. Examples under advanced features name controls; use `<command> --help` for required arguments.
