# Changelog

## 1.98.0 - 2026-12-31

- Reports now distinguish `ERROR` (a check, reviewer or evidence capture failed) from `BLOCKED` (a prerequisite is missing or a policy limit was reached). Neither is a source violation or a pass. JSON consumers should handle `ERROR` alongside the existing verdicts.

## 1.97.1 - 2026-12-31

- Whole-module Go lint now checks up to 50,000 directory entries instead of 20,000, so more checkouts with existing build output can run without cleanup. Source file and byte limits still apply.

## 1.97.0 - 2026-12-31

- Distinguish **Agent checks**, **Automatic edit** and **Manual run** before expanding a report. Separate historical checks keep their revision labels in one agent panel.

## 1.96.0 - 2026-12-31

- Set `scope: "module"` on an existing Go lint binding to check the whole module for working files and automatic edits. Findings in sibling files count. Without this opt-in, the file-only blocker now explains how to run a separate wider check.

## 1.95.0 - 2026-12-31

- Use `/verifier run` directly. Interactive checks always run in the background; remove `--background` from saved commands.
- Missing lint configuration now names the supported tools and where to bind an existing command.

## 1.94.0 - 2026-12-31

- Use `/verifier run --background` in interactive OMP to keep working and receive one report without starting an agent turn. Stop it with `/verifier cancel`.

## 1.93.2 - 2026-12-31

- Quality fixture reviews compare changed tests with their starting source without requiring or sharing prompt history.

## 1.93.1 - 2026-12-31

- Automatic review blockers distinguish rejected prompts, missing agent invocation, aborts, errors and unconfirmed settlement without displaying provider messages.

## 1.93.0 - 2026-12-30

- Review deleted drafts even when a file replaces the containing directory.
- Investigators can finish after their final lookup, correct a citation once and read referenced project guides.
- Add `--prompt-history` after `--investigate` to let Scoped Readability interpret recent conversation alongside the starting code.
- Show automatic and manual reports inline in Tern, with expandable details and a terminal fallback.

## 1.92.1 - 2026-12-30

- Scoped Readability can review a deleted draft, including an untracked file, when the edit starts with `Verifier intent: …`.
- Automatic reviewers now see their remaining lookups and can submit a verdict after reaching the limit without reading more source.

## 1.92.0 - 2026-12-30

- At Quality, start your edit prompt with `Verifier intent: …` to give Scoped Readability the stated goal and a before-and-after comparison without sharing the rest of your prompt.

## 1.91.7 - 2026-12-30

- Automatic investigators now receive required caller and sibling evidence even when they make no additional lookups.

## 1.91.6 - 2026-12-30

- Opt into independent Automatic reviewers with `/verifier mode automatic --allow-project-tools --investigate`. Each can search project code and read supporting lines before reporting. This authorizes larger inputs and additional model calls across the profile.
- Single-call reviews skip unrelated nearby source for rules that don't require it. Larger changed documents can now reach the existing one-time approval step instead of blocking at 16 KB.

## 1.91.5 - 2026-12-30

- One-shot reviewers now receive the assessment fields and a shell example that preserves quoted source when submitting citations.

## 1.91.4 - 2026-12-30

- GitHub review now identifies the recorded PR base and the captured commit when they differ, and shows which SHA to use with `--base`.

## 1.91.3 - 2026-12-29

- Added [report delivery diagrams](docs/design/reporter/reports.md) showing when Verifier displays a card and how it groups automatic findings.

## 1.91.2 - 2026-12-29

- When automatic checks need attention, they now show one expandable report per edit. Checks with the same blocker share an explanation, while distinct evidence and expansion commands stay separate.

## 1.91.1 - 2026-12-29

- If a one-shot reviewer finishes a turn after reading evidence without submitting a verdict, Verifier asks it once to finish in the same session. An unsubmitted review still blocks verification.

## 1.91.0 - 2026-12-29

- Use `--model auto` to review each selected rule with its minimum configured role. Quality includes cheaper rules without promoting them to the advisor. Diagnostics for retained one-shot verdicts list responding models, including fallbacks, excluding error and aborted responses.

## 1.90.7 - 2026-12-29

- Keep routine pending JSON reviews in Bash output without adding a Verifier panel. Use `--reporter text` for an interactive review.

## 1.90.6 - 2026-12-28

- Show only the latest result for each check and scope in an agent turn. A passing rerun clears the earlier finding without adding a success panel.

## 1.90.5 - 2026-12-28

- For direct agent Bash runs, show actionable text in the Verifier panel instead of printing it twice. Bash keeps the full report unless the panel confirms receipt. Redirected output, JSON and review requests keep their full results.

## 1.90.4 - 2026-12-28

- Show identical commit verification failures and blockers once in the turn's panel, with a repeat count.

## 1.90.3 - 2026-12-28

- Make on-demand lint reports easier to scan with verdict colors, distinct evidence headings, and highlighted recovery labels.

## 1.90.2 - 2026-12-28

- Show one expandable on-demand panel per agent turn for Bash verification results that need attention. Full results, including background checks that finish after the turn ends, remain in Bash output.

## 1.90.1 - 2026-12-28

- Run file-scoped ESLint through the documented disposable Compose forwarder. Unsupported wrappers explain why lint did not start and suggest a supported binding. Verifier shows a manual command only if it can present the complete selected arguments safely.

## 1.90.0 - 2026-12-28

- Keep clean agent Bash runs out of the transcript cards. Share available, still-current after-edit findings with the next prompt without starting another turn.

## 1.89.0 - 2026-12-23

- Reclaim obsolete review evidence and unused runtimes automatically. `generation collect` reports expired reviews, reclaimed payload bytes and reasons for keeping work.

## 1.88.0 - 2026-12-23

- Continue one-shot reviews on OMP's configured fallback models after eligible provider errors. After-edit checks still use only their selected model.

## 1.87.0 - 2026-12-23

- Open completed agent-run and automatic reports with Ctrl+O in OMP. See the results in your theme without rerunning checks or leaving the editor.

## 1.86.0 - 2026-12-23

- Lint selected files with ESLint in running Docker Compose services alongside direct root lint. File-scoped reports show the commands and inputs.

## 1.85.1 - 2026-12-23

- Inspect running reviewers and the latest recorded assessment with `timings --explain` without mistaking a completed check for a finished job.

## 1.85.0 - 2026-12-23

- Supply pinned public dependency ranges directly to `assess` with `--external-context`. The reviewer receives the renewed commit or final review without a manual request handoff.

## 1.84.1 - 2026-12-23

- Separate lint consumer and project selection tests and check that both automatic and manual runs report a clean file. No runtime changes.

## 1.84.0 - 2026-12-22

- Check tracked working files with `run --repo` or `run src/` in the CLI and OMP. Follow progress by rule, narrow with `--rule`, and repeat the command to reuse eligible work after interruption.

## 1.83.3 - 2026-12-22

- Clarify test reports across the remaining suites and check that a late pass cannot hide a newer failure. No runtime changes.

## 1.83.2 - 2026-12-22

- Clarify reviewer test reports by naming the condition and expected outcome for each case. No runtime changes.

## 1.83.1 - 2026-12-22

- Mark early passes as provisional and withdraw them in live progress if the final check invalidates them.

## 1.83.0 - 2026-12-22

- Run up to two independent on-demand model reviews together. Follow evidence delivery and individual results with `automatic --progress`; inspect the last coordinator operation with `diagnostics`.

## 1.82.0 - 2026-12-22

- Let commit, PR and single-file reviewers locate tracked paths and text with `review --find-support` and read the relevant pinned lines without adding finding targets.
- Count only paths edited during the turn toward Automatic’s 256-path allowance, not unrelated drafts already in the checkout.

## 1.81.2 - 2026-12-21

- Follow `automatic --progress --model advisor` past selection. See the active rule, waiting count, elapsed time and each result before the next review starts.

## 1.81.1 - 2026-12-21

- Let automatic model reviews continue past one minute. Show elapsed minutes in the editor and offer one optional longer retry after a 10-minute timeout.

## 1.81.0 - 2026-12-21

- Run matching draft scripts at every tier with their declared timeouts, including longer and manual-recommended checks.
- Approve one larger automatic check with `/verifier expand <code>` from its blocked report, without changing profile settings.

## 1.80.6 - 2026-12-21

- Switch between automatic and on-demand sample reports with Tab in `/verifier demo`. Text reports omit runtime generation IDs and digests; JSON retains them.

## 1.80.5 - 2026-12-21

- Color on-demand check results in OMP and interactive `run --reporter text` output. Piped text and JSON stay plain.

## 1.80.4 - 2026-12-21

- Distinguish failed, blocked and passed checks with OMP theme colors in automatic report previews and expanded evidence.

## 1.80.3 - 2026-12-21

- Refresh the feature inventory with the MSSRT 5.42.6 tier assignments and explain when automatic Configuration Intent reviews can run.

## 1.80.2 - 2026-12-21

- Compare configuration edits against the actual checkout, even when Git normalizes line endings or applies checkout filters.

## 1.80.1 - 2026-12-21

- Automatic Configuration Intent now compares the selected files before and after the turn. Start the prompt with `Verifier intent: …` to share just that line. Missing intent or incomplete comparisons block the review before a model call.

## 1.80.0 - 2026-12-17

- Choose checks by minimum model capability. Budget includes scripts and tiny-capable rules, Balanced adds small-model rules, and Quality adds the rest.
- Automatic can send source and spend tokens at every tier. Existing profiles start in Manual at their saved tier. Use `verifier mode automatic --allow-project-tools` to resume after-edit checks. The separate model switch is removed.

## 1.79.0 - 2026-12-17

- Remove `run --worktree` from the CLI and OMP. Use `run` to check uncommitted changes or the latest commit when clean.

## 1.78.0 - 2026-12-17

- Use `run [target] --rule=provider:id` in the CLI and OMP. The separate `verify` command and positional rule IDs are removed. Run each named rule separately.
- Supply the review scope directly. The retired host's `--request` handles, work levels and waivers are no longer accepted. Saved semantic review IDs and `closeout verify` are unchanged.

## 1.77.0 - 2026-12-17

- Use `tier quality` in Automatic mode to check every applicable rule after edits. Automatic model checks require separate consent for the selected tier. Changing tiers turns sharing off.

## 1.76.0 - 2026-12-17

- Share one tier across `run` and after-edit checks. Use `mode manual` or `mode automatic --allow-project-tools` to choose when checks run, `tier` to set the profile default, and `run --tier quality` for a one-time deeper review.

## 1.75.0 - 2026-12-17

- Use `verifier run` or `/verifier run` to check uncommitted changes first and the latest commit otherwise. Choose `latest`, a commit hash, or a file explicitly, and narrow the run with `--rule`.

## 1.74.0 - 2026-12-17

- Default on-demand verification to the latest commit without requiring a pull request. Use `--worktree` for drafts.
- Remove the shared daily limit on automatic model submissions. Automatic model review still requires opt-in.

## 1.73.3 - 2026-12-17

- Recheck captured evidence after waiting for a shared automatic review slot so a concurrent edit cannot send outdated context.

## 1.73.2 - 2026-12-17

- Limit Automatic Balanced model reviews to 10 submissions per rolling 24 hours across the OMP profile. Deterministic checks and explicit reviews are unaffected.

## 1.73.1 - 2026-12-16

- Show automatic Verifier findings in the transcript. Use OMP tool-output expansion to see full evidence instead of a truncated editor widget.

## 1.73.0 - 2026-12-16

- Opt Automatic Balanced into one bounded, low-cost semantic review after edits. Existing profiles remain model-free until explicitly opted in; Quality remains on demand.

## 1.72.5 - 2026-12-16

- Report an explicit blocker when final review has no assessable checks, including in failure-only output.

## 1.72.4 - 2026-12-16

- Match on-demand terminal output to the automatic reporter: check rows, separate evidence, outcome totals, and elapsed time. JSON and semantic review pages are unchanged.

## 1.72.3 - 2026-12-16

- Show compact check rows, evidence previews, totals, and duration for automatic findings. Clean runs still stay quiet.

## 1.72.2 - 2026-12-16

- Show a setup blocker when a checkout configures Prettier but has not declared or installed it. Checkouts with no Prettier setup still stay quiet.

## 1.72.1 - 2026-12-15

- Honor the project's native Prettier configuration, including YAML and configured plugins, in read-only Budget formatting checks.

## 1.72.0 - 2026-12-15

- Lead Verifier status with what runs after edits and what runs on demand. Automatic Balanced adds bounded file checks to formatting and lint without model review. Existing Automatic profiles stay on Budget until explicitly changed.

## 1.71.1 - 2026-12-15

- Show Automatic's model-free Budget checks separately from the tier used for on-demand runs.

## 1.71.0 - 2026-12-15

- Share Automatic mode and the manual tier across open sessions. Existing checkout-only opt-ins stay on demand until you explicitly enable global Automatic with `--allow-project-tools`.

## 1.70.1 - 2026-12-15

- Explain why automatic checks are off here and distinguish pending profile changes from the settings currently in use.

## 1.70.0 - 2026-12-15

- Default manual verification to Balanced when no tier is saved. The tier menu now offers only Budget, Balanced, and Quality. Saved tiers and automatic checks are unchanged.

## 1.69.0 - 2026-12-14

- Use `/verifier run` to run checks in OMP. The standalone `omp-verifier verify` command is unchanged.

## 1.68.0 - 2026-12-14

- Run Balanced without naming a check. It selects bounded executable checks on changed paths; semantic review stays explicit.

## 1.67.0 - 2026-12-14

- Retire the background Verifier advisor. Automatic formatting and lint stay model-free; semantic review runs on demand. Use OMP's native plugin install and uninstall commands.

## 1.66.0 - 2026-12-14

- Use `mode automatic` to run formatting and lint after edits. Existing checkout selections carry over; the manual verification tier is unchanged.

## 1.65.1 - 2026-12-14

- Let the installed one-shot reviewer open and assess its owned successor. Other requests remain outside its session.

## 1.65.0 - 2026-12-14

- Continue one-shot semantic reviews across bounded supporting-evidence renewals. The same reviewer receives changed sections rather than rereading a fully delivered packet, and only the latest request can settle.

## 1.64.0 - 2026-12-14

- Add or remove individual Automatic Budget checkouts without changing the rest of the selection. Existing selections carry over.

## 1.63.2 - 2026-12-14

- Show what verification applies in this session and checkout. Keep healthy setup details out of the default report and complete maintenance commands by prefix.

## 1.63.1 - 2026-12-14

- Show the lint location and rule in Automatic Budget findings instead of clipping the report at the command preview.

## 1.63.0 - 2026-12-14

- Opt one checkout into Automatic Budget formatting and lint without starting a background Verifier advisor or a semantic reviewer.

## 1.62.0 - 2026-12-14

- Choose `command-only` mode for manual verification without a background Verifier advisor. Set the manual tier separately, then start a fresh OMP session.

## 1.61.1 - 2026-12-14

- Run `npm run pre-pr` in this repository for Budget formatting and lint feedback before submission. The release check and CI include the same step.

## 1.61.0 - 2026-12-14

- Budget checks changed files with the project's installed Prettier. Formatting and lint report independently; neither rewrites files.

## 1.60.1 - 2026-12-11

- Manual Budget lint now includes committed changes on a clean GitHub PR checkout without staging files.

## 1.60.0 - 2026-12-11

- Set the profile’s manual verification tier with `verifier tier` or `/verifier tier`, without invoking a model or running checks.

## 1.59.0 - 2026-12-11

- Providers can recommend manual selection for individual checks without changing routine verification for their other checks.

## 1.58.0 - 2026-12-11

- See actionable feedback from scoped executable checks while other checks are still running. Superseded source findings do not count as current advice.

## 1.57.0 - 2026-12-11

- Keep bare verification and routine advisory checks focused on inexpensive executable checks. Use `verify --tier quality` for deeper manual review; final PR review retains its full scope.

## 1.56.0 - 2026-12-10

- Use `timings --rules` to compare retained one-shot reviewer durations, outcomes, and observed token usage without running a check.

## 1.55.0 - 2026-12-10

- Choose `budget`, `balanced` or `quality` on manual CLI verification. Provider cost labels guide selection without enabling automatic review.

## 1.54.0 - 2026-12-08

- Use `--model advisor` to assess with OMP's configured advisor model and effort. The managed verifier uses this binding without asking you for a model. Diagnostics identify the model source for a completed one-shot assessment.

## 1.53.1 - 2026-12-08

- Asking why a finding was reported does not request a review. The advisor uses retained evidence and leaves pending reviews alone.

## 1.53.0 - 2026-12-08

- Read a named review result with `/verifier status <request>` or `diagnostics <request> --reporter text`. Both distinguish retained results from pending work without starting a review.

## 1.52.0 - 2026-12-08

- Pending request diagnostics distinguish a confirmed running assessor from unconfirmed pickup. A prepared request is not proof it was queued.

## 1.51.2 - 2026-12-08

- Repeating a confirmed PR tip review with transcript paths keeps the original request available for assessment.

## 1.51.1 - 2026-12-08

- Review diagnostics report an unknown outcome rather than borrowing a verdict from a different PR, revision or independent preparation.

## 1.51.0 - 2026-12-07

- Run a semantic check from the CLI with `--model provider/model`, or finish its existing request with `assess`. The OMP verifier advisor uses the same assessor and reports the retained finding.

## 1.50.7 - 2026-12-03

- For review status, the primary now checks retained results for the requested revisions instead of inferring a blocker from a launcher error. A tip result is not approval of the full PR.

## 1.50.6 - 2026-12-03

- Runtime-proof handoffs now include known timings from comparable primary runs so reviewers can flag an insufficient deadline before running a probe. Mixed shell timings are not independent proof.

## 1.50.5 - 2026-12-03

- Automatic review identifies retained assessments. After correcting a task handoff, use `--fresh` on the same tip to request a new verdict without losing the earlier assessment.

## 1.50.4 - 2026-12-03

- When a supporting range is too long or extends past the pinned file, the reviewer can correct it on the same request without removing rejected selectors or resubmitting the review from scratch.

## 1.50.3 - 2026-12-03

- The ordinary final review page asks reviewers to obtain missing pinned source before assessing a claim, or name the prerequisite if it cannot be obtained.

## 1.50.2 - 2026-12-03

- When `--context` names a file already selected for review, the rejection identifies the redundant option. Retry the same request without that option and keep the other evidence selectors.

## 1.50.1 - 2026-12-02

- Wait explanations no longer depend on completion markers for unrelated runs. Ordinary timing reports still include their completion details.
- The final review page distinguishes assessment rationale from source citations and explains when to omit `nextCheck`.

## 1.50.0 - 2026-12-02

- Use `/verifier timings <run-id|head>` to distinguish repeated preparation of the same request, a review renewed for more evidence, and separate checks or generations. Recorded times do not establish who was reviewing or why they waited.

## 1.49.2 - 2026-12-02

- If a commit or final reviewer passes a local line range to `--context`, the rejected request shows how to retry it with `--supporting-range`. The rejected batch adds no evidence or finding targets.

## 1.49.1 - 2026-12-02

- Tip-review diagnostics now distinguish a changed pull request or target branch from gaining or losing PR confirmation. These reasons describe why a new request was needed, not whether a reviewer picked it up.

## 1.49.0 - 2026-12-02

- Optional standards can decline an ordinary tip review before its packet is prepared when the pinned changes do not concern that standard. Required checks and cumulative final reviews keep their coverage.

## 1.48.0 - 2026-12-02

- Commit reviews can cite exact lines from a commit-pinned public dependency and use new evidence to reopen a blocked assessment. Findings remain limited to the original changed lines.

## 1.47.2 - 2026-12-02

- When a hunk review asks for unchanged project files alongside unavailable dependencies, the rejection identifies which files can supply pinned lines. Retry those paths on the same request; the rejected batch adds no evidence or finding targets.

## 1.47.1 - 2026-12-02

- When commit or final hunk review rejects `--context` for an unchanged project file, it now points reviewers to `--supporting-range` on the same request. They can supply exact committed lines without restarting the review or widening where findings can be reported.

## 1.47.0 - 2026-12-02

- `diagnostics` retains page deliveries, packet sizes, and measured timing across evidence renewals. Inspect either handle to see what the review had already delivered before the reset, without rereading source or treating an earlier review as approval.

## 1.46.4 - 2026-12-02

- `diagnostics` shows when the current review result was accepted and what it covered, even from a superseded handle. Compare that time with a launcher's deadline without rerunning the review or treating the saved result as fresh approval.

## 1.46.3 - 2026-12-01

- A routine GitHub tip review preserves current semantic requests when a branch and its commit SHA name the same confirmed PR base. Pending requests still need a reviewer and a verdict.

## 1.46.2 - 2026-12-01

- `/verifier timings` shows a copyable resume command beside each pending review so the reviewer can continue in the same checkout.

## 1.46.1 - 2026-12-01

- When a standard requires runtime proof, the handoff now identifies the narrow project command and the behavior to prove. Reviewers are asked to compare the revision, entrypoint and calls actually observed with those required.

## 1.46.0 - 2026-12-01

- Final PR reviewers can cite exact lines from a public dependency pinned to a GitHub commit without adding that dependency to the review scope.

## 1.45.0 - 2026-12-01

- Reviewers can use `--supporting-range` to check unchanged code that explains a PR change, without asking the operator to widen the review or turning those lines into finding targets.

## 1.44.2 - 2026-12-01

- Scoped readability handoffs now ask the primary to pass along the accepted task and its source, so the reviewer can distinguish an intentional change from unrelated edits.

## 1.44.1 - 2026-11-30

- Commit and final reviews make fewer Git calls when checking changed files, without changing which lines are reviewed.

## 1.44.0 - 2026-11-30

- After a changelog-only GitHub PR fixup, reviewers can consult earlier test assessments without carrying approval over to the new head.

## 1.43.0 - 2026-11-30

- Reviewers can request nearby unchanged lines to understand a changed hunk without making those lines finding targets.

## 1.42.0 - 2026-11-30

- Routine GitHub PR checks skip optional files you have marked viewed. Required checks and final PR review still include them.

## 1.41.4 - 2026-11-30

- Commit and final reviews use fewer Git commands to locate changed files.

## 1.41.3 - 2026-11-30

- A single independent semantic blocker now comes with a ready-to-send note and a link to its recorded evidence. The reviewer need not request a second report.

## 1.41.2 - 2026-11-30

- Commit and final review can capture larger changes without including unchanged lines. Setting a changed-source byte limit no longer drops required project guidance.
- A reviewer can cite a related change from the same PR without auditing the whole supporting file or reporting findings against it.

## 1.41.1 - 2026-11-30

- Restore `/verifier` on OMP 19.4. Status and demo no longer depend on retired terminal components.

## 1.41.0 - 2026-11-28

- Routine PR verification reviews changed hunks in the published tip commit. `--final-review` reviews cumulative PR hunks before merge; `--full` selects checks without widening their scope.
- File-only executables no longer run as hunk checks. Optional incompatible checks are skipped; an applicable requirement blocks instead of silently expanding to the file or repository.

## 1.40.0 - 2026-11-28

- Automatic PR review limits source discovery and lint targets to changed files. Governing instructions and tool configuration remain inputs, not audit targets. Broader audits require an explicit request.
- Executable checks must declare changed-file support to run automatically against a PR. An incompatible optional check is suppressed; an incompatible required check blocks instead of running on the repository.

## 1.39.1 - 2026-11-28

- This repository now requires the installed module-boundary check for edits to `omp-plugin/semantic-*.js`. Missing standards are reported as `BLOCKED`; nothing changes in consumer repositories.
- Separated evidence discovery, capture, and assessment validation. Existing requests keep the same evidence and freshness checks.

## 1.39.0 - 2026-11-27

- Automatic PR reviews show where a possible caller mentions a changed filename instead of sending the entire file. Reviewers can retrieve the surrounding code and additional siblings when those relationships matter.

## 1.38.0 - 2026-11-27

- Semantic reviews can retrieve relevant passages from project-declared reference manuals instead of reading each unchanged manual in full for every check. Changed guides and governing instructions remain part of the review.

## 1.37.0 - 2026-11-27

- Continue an installed review by its request ID instead of copying a private cache path. Each action still targets one exact request in its owning checkout.
- Review pages list successfully inspected inventory files by path. Their sizes and hashes remain available in the full JSON export and still participate in freshness checks.

## 1.36.3 - 2026-11-27

- When no state exists for the check named in a review handle, the verifier directs the reviewer back to the exact handle instead of claiming that the review was superseded.

## 1.36.2 - 2026-11-27

- The primary now receives instructions to open the retained check result before quoting evidence or acting on a Verifier findings note.

## 1.36.1 - 2026-11-27

- Clarified who continues a release while checks are pending: the primary coordinates ordinary review, the named verifier assesses it, and a printed handle is not proof that review started.

## 1.36.0 - 2026-11-27

- Verifier blocker notes group current check results by PR or MR and affected location. Open the exact retained report from the note for full provenance, structured results, and literal diagnostic evidence without rerunning verification.

## 1.35.0 - 2026-11-27

- `/verifier status --usage` reports local invocation counts across projects, separating the bare command from explicit `status` without adding a menu entry.

## 1.34.0 - 2026-11-27

- `/verifier status` keeps a compact setup report in the conversation. It distinguishes missing setup from an optional project roster and points to `/advisor status` for live activity. Use `--details` for full generation identifiers and paths.
- Slash commands lead with the result and show what to do next; the CLI's machine-readable reporters and verification meanings are unchanged.

## 1.33.0 - 2026-11-26

- A verifier nearing its context limit can hand an accepted checkpoint to a fresh native reviewer without restarting the review or asking the operator to continue.

## 1.32.2 - 2026-11-26

- Documented how maintainers prioritize hard blockers and review latency, and when repeated defects warrant a design change.

## 1.32.1 - 2026-11-26

- Automatic PR reviews no longer send live caller and sibling source by default when the check does not request it. Reviewers can still retrieve material dependencies before assessing the change.

## 1.32.0 - 2026-11-26

- When transcript presenters are enabled, the primary terminal can show a compact project-lint verdict. Expand the same note with Ctrl+O to inspect the retained evidence.

## 1.31.1 - 2026-11-26

- Verbose lint commands can finish after the retained output limit is reached. Reports distinguish truncated evidence from an interrupted process and no longer list every input filename as evidence of failure.

## 1.31.0 - 2026-11-26

- Users can waive a Verifier gate for one prompt or explicitly for the live session without converting missing or failed verification into a pass.

## 1.30.7 - 2026-11-25

- Verifier reports its own prompt and session startup time in OMP's local debug log, separately from verification runs.

## 1.30.6 - 2026-11-25

- A delivery handoff can use the same bounded lint budget as full PR verification. The advisor rechecks PR state before reporting a source blocker, so a result that arrives after merge stays historical.

## 1.30.5 - 2026-11-25

- A delayed check using a recent, replaced request handle now reports `SUPERSEDED` rather than blocking the current request.

## 1.30.4 - 2026-11-25

- When projects share a lint budget, the timeout report names the work that finished, stopped, or never started and explains how to retry the same scope.

## 1.30.3 - 2026-11-25

- The verifier advisor now inspects Git scope without an interactive pager, so a long PR diff does not wait for a keystroke.

## 1.30.2 - 2026-11-25

- Closeout now explains how to report a lost retained resource without blaming cleanup or asking you to recreate it. The failed receipt remains evidence; a replacement with the same name is not proof of retention.

## 1.30.1 - 2026-11-25

- Check the PR or MR's live state before starting or resuming automatic review. A delayed review-and-merge request no longer starts a check after merge; explicit retrospective checks remain available.

## 1.30.0 - 2026-11-24

- Limit automatic source review to current PR and MR changes. Routine wrap-up no longer requests a Verifier inventory; explicit source and resource checks remain available.

## 1.29.0 - 2026-11-24

- Keep typing during automatic verification. Primary Bash shows ordinary inline output; a native editor widget shows the current check when the verifier advisor runs it privately. Use `automatic --progress` to include check transitions on piped stderr.

## 1.28.0 - 2026-11-24

- Rerun an interrupted verification in the same checkout to reuse completed checks and lint groups. The interrupted command runs again; `--fresh` discards saved work.

## 1.27.1 - 2026-11-23

- A shortened review request path now prompts a retry of the exact page command instead of reporting a generation blocker.

## 1.27.0 - 2026-11-23

- The running OMP Console shows which automatic check started or returned and its execution budget when known. It explains how to return to the conversation without cancelling verification.

## 1.26.0 - 2026-11-23

- `automatic --full` accepts `--lint-budget-ms` to give a slow project's lint wrappers more time without running lint separately or changing other checks' deadlines.

## 1.25.0 - 2026-11-23

- `/verifier timings` shows which checks started and which returned for the same run, including each executable check's timeout budget. An unfinished check is not reported as a timeout.

## 1.24.1 - 2026-11-23

- The verifier advisor requests foreground execution for automatic checks and waits for the original job if Bash backgrounds it, rather than treating the handoff as a timeout.

## 1.24.0 - 2026-11-23

- Pending review summaries now give the reviewer a command to resume the current page or batch. `review --resume --reporter text` preserves progress without treating page delivery as a verdict.

## 1.23.1 - 2026-11-23

- `automatic --request <current-handle> --full` without a scope now explains on stderr how to verify a PR. JSON output remains `[]`, not a verdict.

## 1.23.0 - 2026-11-23

- Timing history distinguishes observed cancellation from a completed run or an unexplained stop.

## 1.22.0 - 2026-11-23

- Closeout can fully inventory a large disposable Git worktree before removal, including ignored dependency files. Use `largeWorktree: true` on the worktree resource; ordinary limits and delivery checks remain unchanged.

## 1.21.0 - 2026-11-23

- `/verifier timings` shows recent runs, individual check durations and outcomes. It distinguishes coordinator runtime from elapsed time through an observed semantic verdict.

## 1.20.0 - 2026-11-20

- `handoff check` binds verification to the pinned delivery. Release keeps the checkout and pin while the check is running or a semantic assessment remains pending; a terminal failure can be reported without treating disposal as a pass.

## 1.19.0 - 2026-11-20

- Independent cleanup verification rechecks the exact receipt set supplied by the primary without retyping private paths. A wrong handoff ID is not a resource failure.

## 1.18.0 - 2026-11-20

- Providers can declare which dependencies their checks use so frozen generations need not copy unrelated extension dependencies. Providers without a declaration keep their full dependency graph.

## 1.17.0 - 2026-11-19

- Verify the retention or removal of an explicitly declared large artifact without raising the 64 MiB limit for ordinary cleanup checks.

## 1.16.0 - 2026-11-19

- Show task cleanup as a compact primary-check result with expandable receipts instead of ending the conversation with paths. Independent verification is reported separately from the primary result.

## 1.15.0 - 2026-11-19

- Limit PR semantic findings to changed lines by default. Use `automatic --base <ref> --whole-file <path>` to review unchanged lines in a selected cleanup file.
- Supply the PR scope to executable checks without suppressing diagnostics from providers that still evaluate whole files.

## 1.14.2 - 2026-11-19

- Expand runtime generation guards and control-flow blocks for readability without changing activation, locking, or request dispatch behavior.

## 1.14.1 - 2026-11-19

- Route semantic command help through the stable launcher without requiring a review request.
- Refresh installed launcher code atomically while preserving the active verification generation.

## 1.14.0 - 2026-11-19

- Provide generated command-local CLI help and reject irrelevant options before execution.
- Replace global option/dispatch logic with Commander-backed verification, semantic review, and lifecycle command owners while retaining result and page-delivery semantics.

## 1.13.1 - 2026-11-18

- Make closeout test resource construction and expected assertion data explicit without changing runtime behavior.

## 1.13.0 - 2026-11-18

- Capture bounded task-resource inventories before cleanup and independently verify fresh final Git, filesystem, and Docker dispositions.
- Distinguish removed, already absent, and intentionally retained resources; report unexplained leftovers, preservation violations, and unavailable evidence.
- Add explicit cleanup-only advisor triggers and `closeout prepare|verify` commands without executing cleanup or changing native completion policy.

## 1.12.0 - 2026-11-18

- Pin coordinator, provider standards, executable checks, and their installed dependencies to isolated runtime generations.
- Activate validated replacements atomically; retain pending reviews and active executions on their original generation, with explicit result provenance and drain-aware cleanup.
- Keep the generated coordinator launcher available during package replacement and expose generation preparation, activation, status, and collection.

## 1.11.0 - 2026-11-18

- Continue oversized required source bundles across bounded evidence batches while retaining complete original-line source, guidance, material context, and freshness checks.
- Expose capture identities and evidence locations in the checkpoint ledger; require one final whole-scope assessment rather than independently approving source fragments.
- Preserve the 256,000-byte/256-file batch limits and 32-batch ceiling. Native advisor context rollover remains outside this continuation protocol.
- Correct recovery guidance to distinguish the default 30 selectors from the explicit request-local allowance up to 256.

## 1.10.0 - 2026-11-18

- Support explicit request-local evidence selector allowances from 30 through 256 with `review --max-context-paths`, including mixed local and pinned external dependencies.
- Preserve the 30-selector default, complete review and freshness requirements, and existing source, file, byte, and continuation-batch limits.

## 1.9.1 - 2026-11-18

- Recover explicit changed-source ranges with the existing bounded streaming scanner, preserving complete original-line coverage and full-source freshness.
- Keep automatic whole-source, excerpt, selector, aggregate, and continuation-batch limits unchanged. Larger complete review bundles can still require unavailable capacity.

## 1.9.0 - 2026-11-18

- Expose source-free semantic review diagnostics: current request, selection and renewal reasons, page progress, terminal state, measured coordinator/capture time, and unattributed elapsed time.
- Preserve equivalent pending requests and real page receipts during opted-in reuse; changed evidence, scope, provider, or capture policy still requires a new complete review.
- Remove indentation from bounded evidence pages without dropping source, citation coordinates, or fields. Full JSON export remains indented.

## 1.8.0 - 2026-11-18

- Admit pinned local Git evidence into semantic reviews without credentials, a new approval workflow, or copying private source into the reviewed repository.
- Preserve immutable revisions, full-source hashes, original lines, bounded capture, and request integrity alongside public external evidence. Reject mutable refs, traversal, symlinks, and non-file selections.

## 1.7.1 - 2026-11-17

- Prefer a validated retained edit-owning checkout during delivery handoff verification, preserving its existing ignored runtime environment.
- Recover detached source only when the original checkout is absent; block changed or foreign originals instead of silently substituting another checkout.

## 1.7.0 - 2026-11-16

- Require semantic FAIL findings to cite selected files or explicitly attribute a regression in unchanged context to a cited selected change.
- Report changed-file scope and captured delivery identities while retaining broader evidence. Label opaque deterministic attribution as provider-owned without filtering its diagnostics.
- Keep preservation-only snapshots separate from authored delivery candidates. Renew older semantic requests before using the new attribution contract.

## 1.6.2 - 2026-11-16

- Make range-boundary test inputs explicit before constructing their scenario table; runtime capture behavior is unchanged.

## 1.6.1 - 2026-11-16

- Capture bounded dependency records from large local lockfiles without admitting the whole file. Streamed ranges retain full-source hashes, original lines, and freshness checks.
- Keep excerpt, whole-source, and aggregate evidence limits distinct; partial changed-source coverage still cannot pass review.

## 1.6.0 - 2026-11-16

- Continue oversized semantic reviews through bounded evidence batches, saved checkpoints, and one explicit whole-scope assessment.
- Preserve complete scope, applicable guidance, citations, and freshness across process resumes; batch failures cannot become aggregate PASS.
- Keep ordinary capture limits and model routes unchanged. Evidence batching does not compact native advisor history or repair provider context-window exhaustion.

## 1.5.4 - 2026-11-13

- Recover renamed sibling evidence at current Git paths while retaining historical provenance, owning guidance, and strict freshness checks.
- Distinguish rejected semantic assessments from unavailable request artifacts and explain how to correct citations without consuming the request.

## 1.5.3 - 2026-11-13

- Make demo shortcuts easy to find in a dedicated control row with bold, accent-colored keycaps.

## 1.5.2 - 2026-11-13

- Keep the advisor demo separate from the conversation in a bordered editor-area preview. Show one sample at a time with Tab switching and visible dismissal controls.

## 1.5.1 - 2026-11-13

- Replace the manual-notification demo with a dismissible preview of OMP's actual advisor cards, without sending advice or recording sample verdicts. Explain normal PASS silence rather than displaying a synthetic success card.

## 1.5.0 - 2026-11-13

- Add `/verifier demo` to preview labeled PASS, FAIL, and BLOCKED samples through the real manual-result notification UI without executing checks or changing verification state.

## 1.4.1 - 2026-11-13

- Hide internal request-intent cards from the chat while preserving advisor context, request-level safeguards, and verification failure reporting.

## 1.4.0 - 2026-11-13

- Bind explicit quick-tweak, normal, and rearchitecture intent to the current request without changing advisor cadence or model routes.
- Skip optional automatic checks for eligible mechanical tweaks while preserving project requirements, explicit verification, and safety/release escalation.
- Reuse exact still-current semantic results for normal follow-ups; invalidate changed scope, source, guidance, and provider evidence without clearing unrelated failures.

## 1.3.0 - 2026-11-12

- Automatically capture oversized required present and authenticated deleted source in bounded chunks, preserving complete coverage, original lines, and one semantic review.
- Record recovery policy and provenance without raising aggregate ceilings, changing explicit source-limit overrides, or inferring semantic approval from complete capture.
- Keep the 16,000-byte chunk ceiling when named-verifier context metadata is unavailable; do not substitute the primary model's token window.

## 1.2.3 - 2026-11-12

- Reconcile automatic delivery candidates against the actual base, retaining committed deletions and current edits while excluding restored paths and removed temporary additions.
- Renew stale delivery-backed semantic requests against current scope, providers, and evidence; discard old approval eligibility while preserving guidance, capture limits, and integrity checks.

## 1.2.2 - 2026-11-12

- Retain accepted semantic results so exact-request review and evaluation retries recover the original verdict without repeating page review or accepting a replacement draft.
- Revalidate request integrity, source, and standards before recovery; consumed legacy requests without retained results still require fresh verification.

## 1.2.1 - 2026-11-12

- Recover sibling-directory evidence for working-tree, staged, and committed whole-directory deletions using authenticated Git inventories instead of requiring removed directories to exist.
- Preserve missing-history, omitted-sibling, capture-limit, and freshness safeguards; historical inventory is evidence, not approval.

## 1.2.0 - 2026-11-10

- Admit explicitly selected, commit-pinned public GitHub contracts into semantic review with bounded retrieval, source hashes, original-line citations, and request integrity.
- Distinguish external evidence from missing project files; preserve local confinement and BLOCKED results for unavailable material contracts without requiring permanent documentation copies.

## 1.1.0 - 2026-11-10

- Verify existing Pyflakes and Oxlint commands without substituting Ruff or ESLint, including explicitly declared wrapper routes and selected-source forwarding.
- Preserve explicit tool selection and warning policy; keep ambiguous selection and wrapper/startup failures BLOCKED with truthful recovery advice.

## 1.0.2 - 2026-11-10

- Stop requiring authenticated deleted guides as live project guidance while retaining their historical source, surviving guidance requirements, and evidence limits.

## 1.0.1 - 2026-11-10

- Keep recoverable changed-document capture actionable after premature PASS/FAIL assessments, preserving request identity, complete scope, limits, and page accounting.
- Guide replacement of oversized retained selectors and recovery of every omitted original line before one complete assessment; genuinely unavailable evidence remains BLOCKED.

## 1.0.0 - 2026-11-09

- Promote the existing declared-check and supplied-standard workflow to the first major release for everyday development; no command, configuration, or result-format migration is required.
- Preserve all current check failures while completing semantic assessments, then deliver them together; a later PASS or empty response must not hide an earlier lint failure.
- Clarify routine use and known native-advisor limits: verification assists development but does not guarantee a completion gate, automatic repair reassessment, lossless model relay, or unlimited review context.

## 0.17.3 - 2026-11-09

- Separate automatic check eligibility from provider execution: one pure policy owns trigger/requirement merging, bounded suppressions, and missing-provider decisions while preserving selected paths and result ordering.

## 0.17.2 - 2026-11-09

- Bind explicit requirement selection to the current reviewer session before evaluating triggers, keeping quoted child rosters and historical probe commands out of parent verification.
- Preserve active temporary-project checks and genuine missing-prerequisite blockers; requirement ownership remains model-guided, not a runtime admission gate.

## 0.17.1 - 2026-11-09

- Make delivery-handoff release an explicit prerequisite in both silent completion and blocker-delivery guidance; a successful native blocker delivery ends review, so resource cleanup must precede it.

## 0.17.0 - 2026-11-09

- Preserve committed delivery source across worktree cleanup with an explicit repository-bound handoff, private exact-revision recovery, and owned release/cancellation.
- Guide primary cleanup and native final-yield review through fresh checks in the recovered checkout without changing model routes, cadence, or FAIL/BLOCKED semantics.

## 0.16.0 - 2026-11-09

- Add standalone bounded lint recovery with an explicit budget up to ten minutes and the original selected paths, preserving whole-project wrapper commands and per-project outcomes.
- Keep automatic lint budgets unchanged; recovery retains BLOCKED timeouts, FAIL findings, and successful-completion requirements for PASS.

## 0.15.4 - 2026-11-06

- Keep valid semantic requests actionable after premature PASS/FAIL assessments with incomplete caller retrieval, preserving PENDING recovery instead of reporting the request as unavailable.
- Retain explicit BLOCKED assessments for genuinely unavailable material evidence, alongside scope, freshness, paging, and citation safeguards.

## 0.15.3 - 2026-11-04

- Require semantic verdicts to follow the completed assessment, resolving contradictions among status, summary, rationale, citations, and next check before submission.
- Preserve genuine assertion violations and missing-evidence blockers while keeping compliant navigation assessments private; runtime validation remains structural and evidence-based, not a semantic truth guarantee.

## 0.15.2 - 2026-11-04

- Bind native Verifier advice to its own current check execution, keeping quoted reports and nested QA results out of outer-review blocker delivery.
- Keep completion-only updates silent after review completion, and leave project repairs to the primary so genuine current FAIL/BLOCKED results are reported rather than repaired by the reviewer.

## 0.15.1 - 2026-11-04

- Keep explicit ESLint wrapper failures BLOCKED unless their output contains recognized lint findings, rather than treating startup failures as source violations.
- Preserve command and prerequisite diagnostics, genuine lint FAIL, and successful PASS without provisioning tools or changing lint rules.

## 0.15.0 - 2026-11-02

- Verify complete committed PR scope against an explicit actual base with `automatic --base`, including earlier commits and stacked-parent boundaries, without selecting unrelated dirty files.
- Add opt-in `appendPaths: true` to existing lint bindings, forwarding validated sources as individual cwd-relative arguments while preserving fixed argv, broader configuration scope, and empty/deleted-only non-applicability.
- Teach the verifier advisor to use the current PR's evidenced base and report missing base prerequisites honestly rather than guessing a branch or falling back to full-project lint.

## 0.14.0 - 2026-11-02

- Compose supported non-fixing npm lint scripts with a package-local `lint.executionWrapper` argv prefix, keeping container routing and runtime setup owned by the project.
- Execute from each owning package, preserve fixed-argv binding precedence and existing script scope, and classify delegated lint findings and missing prerequisites without host-runtime fallback.

## 0.13.0 - 2026-10-29

- Add a bounded, programmatic project-lint catalog for JavaScript/TypeScript (ESLint), Ruby (RuboCop), Go (golangci-lint), Python (Ruff), and Shell (ShellCheck).
- Discover existing project tooling, preserve non-fixing scripts and explicit wrapper commands, and report missing prerequisites separately from lint violations without installing or configuring linters.
- Keep mixed-language outcomes and owning-project scope explicit; normalize successful deterministic `N/A` entries to no selected results rather than lint approval.

## 0.12.2 - 2026-10-29

- Admit byte-heavy required semantic scopes in the existing bounded 256-file / 1,024,000-byte tier, even when fewer than 40 files are required.
- Preserve ordinary small-scope limits and prevent optional caller/sibling discovery from raising them; keep complete coverage, source identity, freshness, citation, paging, and overflow safeguards.

## 0.12.1 - 2026-10-29

- Add project-local ESLint checks, locked development dependencies, and reproducible CI setup; run non-fixing lint with zero allowed warnings as part of `npm run release:check`.
- Resolve existing recommended-rule violations while preserving roster matching, verification input isolation, and reported error messages; retain caught errors as diagnostic causes.

## 0.12.0 - 2026-10-27

- Add an explicit request-local `--max-source-bytes` option to fresh semantic captures, including authenticated committed deletions just above the default 16,000-byte limit.
- Preserve the selected cap through recovery and assessment, reset independent captures to defaults, and retain aggregate, excerpt, identity, freshness, and citation safeguards.

## 0.11.3 - 2026-10-27

- Reconcile earlier automatic semantic requests with current delivery scope and provider availability before presenting a current blocker.
- Retain fresh assessment for applicable work under changed providers, genuine current prerequisite failures, and fail-closed direct stale-request validation.

## 0.11.2 - 2026-10-27

- Recognize complete admitted changed guides as required project guidance, allowing bounded recovery without demanding a duplicate over-limit record.
- Keep partial or unavailable changed guides blocked and preserve current source identity, citation, scope, and evidence-limit checks.
- Keep the README focused on everyday use, linking detailed semantic-review and recovery procedures to their existing protocol reference.

## 0.11.1 - 2026-10-27

- Recover from an invalid retained context selector with `review --remove-context`, adding corrected ranges without losing other selections or narrowing the changed scope.
- Renew current evidence and page receipts after selector edits; preserve full-source coverage, freshness, citation checks, and existing evidence limits. Unknown removals leave the current request unchanged.

## 0.11.0 - 2026-10-27

- Distinguish supported, unfinished semantic requests as `PENDING` rather than final `BLOCKED` verdicts. Successful preparation, retrieval, and missing-page recovery exit `0` without becoming PASS or a failed tool call. Final `FAIL`/`BLOCKED` still exits `1`, and invocation errors exit `2`; consumers must inspect result status rather than infer approval from exit `0`.
- Preserve pending work in failure-only output and provide the exact next review or evaluation command on every bounded page, retaining opaque request identity and whole-scope assessment.
- Record delivered text pages against the current request's canonical view and refuse to consume an assessment while any page is missing. Return the first missing page as PENDING work; request renewal resets receipts, and JSON cannot bypass an enrolled text review.
- Keep unread pages as verifier-owned work until an accepted final result; preserve genuine unavailable-prerequisite blockers, source/citation freshness, silent successful outcomes, and existing native model routes and cadence. These instructions do not add a native completion veto.

## 0.10.24 - 2026-10-27

- Reconcile restored candidate files against an evidenced run or delivery baseline before automatic selection, without dropping committed changes or authenticated deletions.
- Keep obsolete-scope failures historical rather than current blockers; distinguish compaction replay from fresh edits while preserving genuine failures and manual-check scope.

## 0.10.23 - 2026-10-26

- Automatically admit large required scopes within a 256-file / 1,024,000-byte snapshot when changed paths, explicit material context, and owning guidance exceed the ordinary 40-file budget.
- Preserve the smaller budget for ordinary scopes and optional discovery; distinguish required-capacity failures from optional omissions while retaining whole-scope paging, complete source coverage, authenticated deletions, freshness, and citation checks.

## 0.10.22 - 2026-10-26

- Reserve representative sibling source from each changed directory before broad filename-matched caller candidates consume the shared evidence budget.
- Distinguish absent siblings from discovered-but-uncaptured or explicitly captured source; report affected boundaries, exact capture-limit rejections, and targeted range recovery without changing scope or limits.

## 0.10.21 - 2026-10-23

- Return the existing bounded first review page immediately for single pending text results, removing the extra inspection call before semantic context recovery.
- Batch known material context additions and reuse preparation/recovery pages already delivered; preserve mixed-result handles, complete changed scope, authenticated deletions, evidence limits, and current-request validation.

## 0.10.20 - 2026-10-23

- Recover the validated current semantic request when a late read or assessment targets superseded work; never apply the old assessment or selectors to its replacement.
- Distinguish already-assessed replacement work with a non-verdict `SUPERSEDED` lifecycle result; preserve genuine current blockers, freshness validation, complete-scope paging, and native result delivery.

## 0.10.19 - 2026-10-22

- Bind initial automatic verification to each edit-owned checkout, grouping complete changed scopes by Git root rather than the session's startup directory or matching filenames.
- Validate semantic request ownership before assessment; renew wrong-root requests from the established checkout while preserving deletions, context recovery, and fail-closed missing evidence.

## 0.10.18 - 2026-10-22

- Anchor semantic context recovery to the current request's checkout, changed scope, captured source, and directory inventory rather than stacked-child or remembered paths.
- Recover mistakenly requested optional files with a fresh complete-scope request; preserve authenticated deletions, genuinely missing material-dependency blockers, and unchanged coordinator validation.

## 0.10.17 - 2026-10-22

- Distinguish optional sibling evidence omissions from unavailable material dependencies before reporting a semantic budget blocker.
- Require targeted schema/backfill and real runner recovery within existing evidence limits; preserve whole-scope assessment, genuine missing-context blockers, and fail-closed validation.
- Ground material dependency claims in project source and preserve opaque request paths during recovery; provider source identities are not application imports.

## 0.10.16 - 2026-10-22

- Clarify native strict final review versus a current-PASS completion gate, including repair reassessment, unavailable-review handling, and runtime/configuration ownership.
- Reconcile the lifecycle diagram and historical standards-delivery reference; distinguish status/loading smoke, correction-cycle evidence, and unattended completion-gate proof without changing runtime behavior.

## 0.10.15 - 2026-10-21

- Admit one combined semantic snapshot up to 256,000 bytes while preserving complete-source coverage, original citations, freshness, and the remaining bounded retrieval limits.
- Add built-in `review --reporter text --page` inspection with lossless UTF-8-safe pages, reversible line wrapping to avoid output/column elision, and unchanged request identity; keep full JSON exports and one whole-scope verdict.
- Count authenticated deleted source against the same byte/file budget and keep genuine overflow BLOCKED.

## 0.10.14 - 2026-10-21

- Recover real runner/discovery caller context with `review --caller-context` when filename matching cannot identify a test's runtime entrypoint.
- Preserve renewal, bounded capture, owning guidance, and source freshness; require source citations for runtime-caller claims and expose actionable caller acquisition limits without inferring global completeness or PASS.

## 0.10.13 - 2026-10-21

- Keep required guidance scoped to changed paths and explicitly selected material boundaries instead of unrelated heuristic caller matches.
- Reuse explicit caller/sibling excerpts without duplicate capture, bound optional records, and expose required-by guidance plus exact evidence-capacity diagnostics and competing records.

## 0.10.12 - 2026-10-21

- Recover committed deleted-source evidence from authenticated local Git history before any semantic capture, including deletions followed by unrelated commits or merged through a first-parent boundary.
- Preserve deleted scope, source hashes, original-line citations, and fail-closed handling of unavailable history and bounded source.

## 0.10.11 - 2026-10-20

- Capture bounded per-directory sibling inventories so complete absence remains valid evidence when unrelated repository-wide source coverage is truncated.
- Keep unreadable, uninspected, and over-budget sibling boundaries BLOCKED; retain independent caller coverage, source citations, and stale/tampered-request checks.

## 0.10.10 - 2026-10-20

- Keep supported semantic assessments pending across policy interruptions; follow the policy, then resume with current evidence or prepare a fresh same-scope request when necessary.
- Reserve silent completion for completed applicable checks; unavailable execution prerequisites report concrete BLOCKED diagnostics instead of silently abandoning assessment.

## 0.10.9 - 2026-10-20

- Preserve validated structured BLOCKED results from nonzero deterministic check exits, including the original summary, prerequisite evidence, and next check.
- Keep contradictory PASS/nonzero exits and malformed or unavailable execution fail-closed; advisor routing, cadence, and completion policy are unchanged.

## 0.10.8 - 2026-10-19

- Document the existing coordinator's explicit pre-cleanup source handoff for transient scripts, without an earlier model assessment or a second capture runtime.
- Keep uncaptured absent paths BLOCKED; explain the bounded current-request lifetime, original-source identity, and required fresh assessment after cleanup.

## 0.10.7 - 2026-10-19

- Use quality standard in verifier guidance, readable result labels, and current documentation while preserving the version-1 `gold` wire field and all verification semantics.
- Document the coordinated version-2 `qualityStandard` cutover plan; no one-sided provider schema rename or model-route change is activated.

## 0.10.6 - 2026-10-19

- Scope native release-QA proof to each current named-advisor review, actual selected paths, and correction/recheck cycle; distinguish setup failures, later errors, and authorized task-local model coverage without changing runtime behavior.

## 0.10.5 - 2026-10-19

- Recover oversized required changed-code evidence through complete bounded source chunks without increasing retrieval ceilings; partial coverage remains BLOCKED and original citation locations and full-source freshness remain enforced.

## 0.10.4 - 2026-10-19

- Label semantic regression scenarios with accurate Arrange, Act, and Assert phases to satisfy the supplied test-alignment standard; runtime behavior is unchanged.

## 0.10.3 - 2026-10-19

- Prioritize changed and targeted semantic context, owning/ancestor guidance, and nearby source before optional broad evidence; unrelated subtree guides no longer make the assessed boundary require repository-wide guidance capture.
- Recover bounded guide chunks with `review --context 'path#Lstart-Lend'`, preserving original citation lines, explicit omitted ranges, full bounded-source freshness hashes, and fail-closed missing-source checks.

## 0.10.2 - 2026-10-19

- Clarify Learner's human-correction coverage, the provider's rule/contract ownership, and Verifier's independent code-adherence verification responsibility.
- Document the tracked-rule versus current-result distinction and a scoped correction/recheck example without changing runtime behavior or claiming outstanding native acceptance QA passed.

## 0.10.1 - 2026-10-16

- Label captured project source with original one-based line numbers so semantic citations do not require counting JSON array entries.
- Preserve strict request and citation validation; clarify correction of rejected assessment input from current review evidence before declaring a check unavailable.

## 0.10.0 - 2026-10-16

- Consume explicit `mode: agentic` standards contracts alongside existing deterministic verification entries, using the existing verifier model rather than a second review lane or metric proxy.
- Capture current changed code, callers, siblings, and project guidance; complete semantic assessments with validated source citations and fresh request identity. Missing evidence, stale/reused requests, and changed provider or project context remain BLOCKED.
- Add bounded project `requirements` so missing required providers are observable, while preserving reasoned exceptions as SUPPRESSED.
- Expose `review` and `evaluate` CLI commands and readable standard/Gold evidence. Complete supported semantic requests before blocker delivery; successful and no-action reviews remain silent.
- Preserve literal shell-sensitive install paths across every generated coordinator command. Document correction behavior separately from a hard completion veto, which this advisor integration does not implement.
- Keep semantic source inspection readable as structured line arrays and wrap long result prose, so the bash-only advisor can relay complete evidence without retrieving a truncated output artifact.

## 0.9.4 - 2026-10-15

- Await guidance and roster reconciliation during extension registration so the first native advisor import uses current installed instructions rather than the previous generated copy.
- Use OMP's active-profile SDK for initial setup and context-directory fallbacks, including status and cleanup; retain session-start reconciliation for later sessions.
- Exercise extension registration in the generated-command regression, preserving literal shell-sensitive install paths and observed failure-to-repair behavior.
- Evaluate explicit requirements only on fresh triggers; historical requests/results and primary-only continuation reminders do not independently rerun checks.
- Complete no-action advisor reviews with normal private final text rather than requiring an empty response. Reserve native advice for actual failure/blocker results.

## 0.9.3 - 2026-10-15

- Make successful/no-action review completion explicit: after applicable check attempts finish, end the advisor turn without final-response text or an advice call.
- Distinguish primary-agent completion/status messages from verifier results and reserve native delivery for complete failure/blocker results.

## 0.9.2 - 2026-10-15

- Treat completed empty failure-only output, including `(no output)`, as the silent branch rather than an unreadable check result.
- Require an observed execution diagnostic before synthesizing a verifier-execution blocker; missing rendered exit metadata alone is not a failure.
- Run an explicit project's supplied check command directly instead of treating its result label as an installed manifest id.

## 0.9.1 - 2026-10-15

- Require complete observed failure results in advisor guidance; use actual FAIL/BLOCKED classifications instead of a status-format placeholder.
- Distinguish inapplicable automatic verification from blocked execution so missing changed paths and skipped checks do not become invented blockers.
- Preserve bounded malformed-check output as evidence and supply a next check in the coordinator's BLOCKED result. Advisor output admission remains model-mediated.

## 0.9.0 - 2026-10-14

- Add a shared human-readable text reporter for CLI and slash-command results, preserving multiline evidence and next checks without dumping path-selection metadata.
- Keep JSON output as the CLI default and expose explicit `--reporter json|text` selection plus failure-only execution reporting.
- Have the verifier advisor request and relay failure-only text instead of raw JSON. Successful, suppressed, and empty results remain silent.

## 0.8.19 - 2026-10-13

- Specialize the verifier model as a check selector/executor, not a second reviewer. Failure feedback relays the actual JSON check results through native advisor transport without added advice.
- Expose JSON `checks` discovery and `verify [<check-id>...]` execution to the advisor's packaged CLI, sharing manual execution semantics with `/verifier verify`.
- Require executed evidence for explicit project checks. Keep successful/no-action automatic results silent; this remains a prompt contract, not a runtime admission guarantee.

## 0.8.18 - 2026-10-13

- Correct silence-policy ownership: the observed no-action note violates Verifier guidance, not an evidenced OMP runtime contract. Withdraw the misattributed upstream report and keep the unresolved failure in Verifier #117. No runtime, prompt, or model-route change.

## 0.8.17 - 2026-10-13

- Document the withdrawn prompt-only silence proposal, versioned advice-admission capability limits, and named-advisor QA evidence requirements. The original upstream-defect attribution was incorrect; corrected in 0.8.18. No runtime, prompt, or model-route change; verifier noise remains tracked in Verifier #117.

## 0.8.16 - 2026-10-10

- Document verifier discovery/execution inputs, evidence semantics, package ownership boundaries, and test proof sources.

## 0.8.15 - 2026-10-09

- Shell-quote the installed coordinator path so automatic checks work literally in installation paths containing quotes or shell syntax.
- Replace prompt-phrase and mirrored-template assertions with a generated-command failure/remediation regression.

## 0.8.14 - 2026-08-20

- Use Node's native `#root/…` imports without a bundler or custom loader.

## 0.8.13 - 2026-08-20

- Aligned verifier documentation and global-advisor lifecycle boundaries with current project patterns.

## 0.8.12 - 2026-08-20

- Pass matching automatic-check paths to verification entries so they can avoid reporting unrelated project files.

## 0.8.11 - 2026-08-20

- Clarified that the `automatic` subcommand is the packaged verifier coordinator and successful results stay silent.

## 0.8.10 - 2026-08-20

- Scoped advisor-triggered automatic checks to paths changed by the current turn instead of every uncommitted worktree path.

## 0.8.9 - 2026-08-19

- Documented the standard release workflow and end-to-end advisor correction QA.

## 0.8.8 - 2026-08-19

- Derived the advisor's automatic-verification CLI path from the installed package.

## 0.8.7 - 2026-08-19

- Invoked the packaged automatic-verification CLI by its installed path for advisor shell access.

## 0.8.6 - 2026-08-19

- Required the verifier advisor to run automatic checks after every changed turn.

## 0.8.5 - 2026-08-19

- Routed automatic verification through the verifier advisor CLI instead of agent-end notifications.

## 0.8.4 - 2026-08-18

- Run verification modules with Node instead of OMP's executable.
- Name plugin-registry discovery steps explicitly and add a focused runtime-selection regression.

## 0.8.3 - 2026-08-18

- Discover verification manifests from OMP's plugin registry instead of scanning every transitive package.

## 0.8.2 - 2026-08-18

- Kept automatic verification running after `agent_end` without consuming OMP's extension-handler timeout budget.

## 0.8.1 - 2026-08-13

- Preserve a verification's JSON `FAIL` result when it exits with code `1`.

## 0.8.0 - 2026-08-13

- Automatically run installed verification manifests whose explicit path triggers match changed Git-worktree paths, with visible scoped suppression and fail-closed evidence.

## 0.7.0 - 2026-07-23

- Added optional discovery and execution of installed plugin verification manifests through `/verifier checks` and `/verifier verify`.

## 0.6.36 - 2026-07-20

- Kept successful verifier startup silent while retaining warning notifications for setup failures.

## 0.6.35 - 2026-07-20

- Simplified successful verifier startup notifications to confirm that the advisor is ready.

## 0.6.34 - 2026-07-20

- Clarified and tested that setup refreshes the generated agent-owned verifier guidance file.

## 0.6.33 - 2026-07-20

- Aligned verifier installation with OMP Learner by syncing guidance into the active agent directory.

## 0.6.32 - 2026-07-19

- Restored OMP's stock default advisor, inserted verifier second, and removed obsolete generated-roster and local-rules compatibility code.

## 0.6.31 - 2026-07-19

- Focused generated verifier guidance and local rules on explicit policy checks; retained legacy generated-file recognition for safe migration.

## 0.6.30 - 2026-07-19

- Classified explicit local verifier requirements consistently as PASS, FAIL, or BLOCKED before raising actionable advice.

## 0.6.29 - 2026-07-19

- Limited verifier advice to explicit downstream verification-policy requirements, leaving generic advisor review to OMP.

## 0.6.28 - 2026-07-18

- Bootstrapped verifier guidance as a separate `verifier` advisor without replacing regular or independent advisors.

## 0.6.27 - 2026-07-17

- Preserved independent advisors while refreshing the verifier-owned default advisor.

## 0.6.26 - 2026-07-17

- Separated verifier status collection from status rendering and added focused status coverage.

## 0.6.25 - 2026-07-17

- Removed an unused filesystem import from the verifier plugin.

## 0.6.24 - 2026-07-17

- Made direct-risk review inspect omitted code and identify caller-supplied `eval` as arbitrary code execution.

## 0.6.23 - 2026-07-16

- Added focused verifier concerns for direct code risks visible in changed files.

## 0.6.22 - 2026-07-16

- Added GitHub Actions release checks for pull requests and `main` pushes.

## 0.6.21 - 2026-07-16

- Restored `/verifier uninstall` for safe generated-file cleanup before plugin removal when OMP lifecycle hooks are unavailable.

## 0.6.20 - 2026-07-16

- Aligned maintainer concepts with the global-only verifier install, status, and uninstall lifecycle.

## 0.6.19 - 2026-07-15

- Migrated prior generated local verifier guidance to include semantic-style templates without replacing customized files.

## 0.6.18 - 2026-07-15

- Added local-first semantic style verification guidance and downstream Gold-example templates.

## 0.6.17 - 2026-07-14

- Stopped setting verifier advisor tools; local OMP configuration now owns advisor runtime settings.

## 0.6.16 - 2026-07-14

- Made the default verifier watchdog lighter by removing advisor tools and trimming broad code-quality review guidance.

## 0.6.15 - 2026-07-14

- Removed the manual `/verifier uninstall` slash command; cleanup remains available through the plugin lifecycle hook when OMP supports it.

## 0.6.14 - 2026-07-14

- Removed manual verifier install and project-local init commands; kept only status and uninstall.

## 0.6.13 - 2026-07-14

- Clarified that automatic plugin-uninstall cleanup depends on a future OMP lifecycle-hook release.

## 0.6.12 - 2026-07-14

- Added an OMP uninstall lifecycle hook to clean generated global verifier files when supported by OMP.

## 0.6.11 - 2026-07-14

- Made global replace verifier setup automatic when the plugin loads, removed project-local install, and made uninstall clean generated global files.

## 0.6.10 - 2026-07-14

- Added verifier guidance to flag cramped adjacent logical blocks when local spacing precedent expects separation.

## 0.6.9 - 2026-07-14

- Changed verifier advisor no-issue guidance to use an explicit `No advice.` response instead of an empty silent response.

## 0.6.8 - 2026-07-09

- Added `/verifier init-local [replace]` for project-local verifier guidance scaffolding.

## 0.6.7 - 2026-07-09

- Added verifier guidance to apply repo-local test standards before approving changed test files.
- Made the README `/verifier status` example version-neutral.

## 0.6.6 - 2026-07-09

- Added copyable project-local verifier rule examples for targeted tests, browser QA, service prerequisites, and high-risk areas.

## 0.6.5 - 2026-07-09

- Replaced SSH-only install guidance with public GitHub install guidance and documented the public package-surface audit.

## 0.6.4 - 2026-07-09

- Added verifier guidance to flag mixed dependency manifest/lockfile changes with unrelated source changes when local or global commit rules require isolated dependency-resolution commits.

## 0.6.3 - 2026-07-08

- Added baseline code-quality guidance from WRAP conventions: readability, low complexity, separation of concerns, domain modeling, and intentional duplication.

## 0.6.2 - 2026-07-08

- Removed duplicate `/verifier doctor`; `/verifier status` now includes plugin version and readiness metadata.

## 0.6.1 - 2026-07-08

- Made `npm run reinstall` uninstall the existing plugin before installing the current pushed commit, avoiding Bun dependency-loop failures.

## 0.6.0 - 2026-07-08

- Added `/verifier doctor` readiness output with installed plugin version, replace-option availability, and status evidence.
- Split project customization into `WATCHDOG.local.md`, imported by the generated `WATCHDOG.yml` wrapper and preserved on uninstall.

## 0.5.2 - 2026-07-07

- Added explicit `replace` install option for overwriting customized verifier `WATCHDOG.yml` files.
- Added a generated `WATCHDOG.yml` marker and migration for serialized quoted-string verifier wrappers.
- Documented post-release remote reinstall as required before claiming an installed release.

## 0.5.1 - 2026-07-07

- Reworked `/verifier status` to show a concise summary plus path-bearing file details for manual inspection.

## 0.5.0 - 2026-07-07

- Changed generated `WATCHDOG.yml` to configure the default advisor with verifier guidance instead of adding a second `Verifier` advisor.
- Preserved customized `WATCHDOG.yml` files during install and uninstall; old generated rosters still migrate or remove cleanly.

## 0.4.0 - 2026-07-07

- Replaced `/verifier info` with `/verifier status`.
- Added status reporting for active agent dir, global/project `WATCHDOG.yml`, global `config.yml`, and project `.omp/config.yml`.

## 0.1.9 - 2026-07-07

- Added second-layer completions for `/verifier install local|global` and `/verifier uninstall local|global`.
- Removed the `--force` option; install and uninstall now apply to the targeted verifier files directly.
- Documented using `Scope: project` in advisor configuration to view project-level advisors after a global install.

## 0.1.8 - 2026-07-07

- Added `/verifier install global` and `/verifier uninstall global` for user-level `WATCHDOG.yml` setup.
- Made install refresh the targeted generated `WATCHDOG.yml` by default.
- Preserved project-local install behavior as the default.

## 0.1.7 - 2026-07-07

- Added `/verifier` subcommand completions for `install`, `uninstall`, and `info`.
- Documented the lightweight feature workflow and release pattern.

## 0.1.6 - 2026-07-07

- Changed generated `WATCHDOG.yml` to keep OMP's default advisor and add `Verifier` as a second advisor.

## 0.1.5 - 2026-07-07

- Replaced bootstrap-specific slash commands with `/verifier install`, `/verifier uninstall`, and `/verifier info`.
- Added safe uninstall behavior that removes generated verifier files and preserves customized project config.

## 0.1.4 - 2026-07-07

- Reduced the plugin to advisor injection only: `/verifier-bootstrap`, `/verifier-info`, and upstream `WATCHDOG.md`.
- Removed verifier task agents, PR handoff, planning tools, app boot planning, and PR comment formatting.
- Stopped hard-coding the advisor model; bootstrap now uses the user's default advisor model.

## 0.1.3 - 2026-07-07

- Added `/verifier-bootstrap [--force]` to scaffold project-local advisor config and `WATCHDOG.yml` importing upstream verifier rules.

## 0.1.2 - 2026-07-07

- Switched remote reinstall verification from Bun tag refs to explicit commit pins after Bun failed to resolve the pushed `v0.1.1` tag.

## 0.1.1 - 2026-07-07

- Replaced the WRAP-specific verifier prompt with a generic project verifier prompt that reads local repo conventions first.
- Updated `/verify-pr` to hand off to the project-aware verifier and require local conventions before checks.
- Added `WATCHDOG.md` for advisor-style always-on verifier review through OMP's built-in advisor runtime.
- Added concepts documentation for verifier workflow, install lessons, release flow, and current runtime limits.
- Documented setup, `/verify-pr`, `/verifier-info`, local linking, SSH install recovery, OMP docs, and per-project customization.
- Added release verification guidance for clean SSH reinstalls, explicit commit pins, package-version checks, and installed-tree checks before claiming a remote plugin release works.

## 0.1.0 - 2026-07-07

- Added verifier and WRAP verifier task-agent prompts.
- Added OMP extension command wiring for `/verify-pr` and `/verifier-info`.
- Added planning tools for verification plans, app boot envs, and PR comment text.
- Added remote SSH install instructions for restricted GitHub access.
- Added smoke coverage for extension registration and command/tool behavior.
