# OMP Verifier Concepts Reference

## Product Shape

On-demand checks use the same coordinator from OMP and the CLI. Explicit semantic reviews use a one-shot reviewer to assess a supplied standard; the coordinator validates and retains the result. One shared mode and tier apply per OMP profile, across projects and sessions. Manual and Balanced are the defaults. Manual waits for an explicit command; Automatic adds eligible after-edit feedback. The explicit `automatic` CLI command is a separate change-scoped coordinator entry point, not a profile preference.

## Profile Settings

The slash commands and CLI read and write the same profile settings. `mode manual` and `mode automatic --allow-project-tools` change the mode without changing the tier. Enabling Automatic requires explicit project-tool consent; repeating `mode automatic` while already enabled leaves the settings unchanged. `tier budget`, `tier balanced`, and `tier quality` change the tier without changing the mode or starting checks. The shared tier governs `run` and after-edit selection, not the explicit delivery coordinator.

All three tiers work in either mode. `run --tier quality` overrides only that invocation. Automatic includes model calls and can incur charges at every tier. Use Manual to stop after-edit checks. Explicit `run` prepares model requests unless you supply `--model`.

Profiles from before 1.80 start in Manual. An active profile-wide Automatic tier takes precedence over the former on-demand tier. Re-enable Automatic explicitly to resume after-edit checks.

## Automatic Edit Feedback

Budget includes applicable scripts and low-cost model rules (`@tiny`). Balanced adds medium-cost rules (`@smol`). Quality adds high-cost and unclassified rules (`@advisor`). These are configured OMP roles, not fixed models. Each eligible rule gets a separate session without the primary conversation.

By default each model gets one call without tools. `mode automatic --allow-project-tools --investigate` instead authorizes larger initial inputs and additional model calls profile-wide. Reviewers receive the standard, changed source and guidance, then choose which indexed code to search and read. The 16 lookups per attempt share a ten-minute initial deadline. A timeout leaves the rule blocked unless you approve one fresh attempt of up to 20 minutes. Reviewers cannot run commands or write files. Search is limited to indexed code, not a guarantee of complete repository coverage. Re-enable Automatic without `--investigate` to revoke this access.

Investigators can read indexed `docs/references/*.md` guides named in captured project guidance. Once lookups run out, the reviewer must finish without tools. An invalid citation gets one tool-free correction within the same deadline. If the corrected quote still cannot be verified, the check stays blocked.

In Tern, automatic and on-demand reports appear inline in OMP. Click Details to expand or collapse a report. Without native surfaces OMP displays the report in the terminal.

All tiers honor project suppressions and run matching draft scripts with their declared timeouts. A provider's manual recommendation does not exclude a rule. As with a draft `run`, scripts receive changed paths, not a fabricated commit or hunk range. After-edit feedback never replaces required delivery review.

For automatic Configuration Intent, start your edit prompt with a line such as `Verifier intent: Remove east from regions.yaml and preserve all other entries in order.` Only the text after that prefix on the first line is shared as intent, not the rest of the prompt. The reviewer compares selected files before and after the turn, including pre-existing drafts. Missing intent, combined turns or incomplete evidence block this rule before dispatch. For a committed comparison, use explicit review with a handoff instead.

At Quality, the same first line gives Scoped Readability your stated goal and a comparison for the edited code. Alternatively, `/verifier mode automatic --allow-project-tools --investigate --prompt-history` lets that reviewer interpret your request independently across this profile. Unless you supply the explicit first line, the configured reviewer receives the current prompt and up to eight recent user and assistant text messages from the active branch (24,000 characters total, up to 12,000 from the current prompt). This may include private text. Tool results are excluded. Repeat the command without `--prompt-history` to stop sharing.

Dirty files use the starting draft; clean files use the starting Git commit, which can differ in line endings. New files are marked absent before the edit. Verifier captures up to 256,000 bytes of dirty code locally and includes up to 256,000 bytes of prior code per comparison. Incomplete comparisons block this rule. Without either source of intent or when edits span turns, the reviewer gets the usual current source and guidance without a turn comparison.

Automatic checks start with 256 paths. Single-call reviews start with 24,000 evidence bytes. All reviews start with 8,000 reply bytes. After one minute the editor widget shows elapsed minutes. Missing context or a failed worker blocks that rule rather than establishing a defect. Verifier checks the mode, tier and source before sending evidence and publishing results. New edits cancel superseded review. Expandable findings appear in the transcript without starting another turn.

For after-edit feedback, Verifier reads complete changed files up to 256,000 bytes each, subject to the local evidence budget. In single-call mode, the sending limit includes the rule, changed source and project guidance. Only rules requiring callers or siblings receive nearby source in that packet. A large file or standard can require one-time approval to send the complete packet. With `--investigate`, any reviewer can look up nearby indexed code as needed, without the single-call approval step.

A limit report may offer `/verifier expand <code>`. Submit the displayed command in the same OMP terminal or RPC session and checkout after checks finish, before starting another turn. Ignoring it leaves the check blocked. Each code approves only the stated increase, once. No profile setting changes. A separate CLI process cannot access this session’s in-memory evidence.

- **Paths:** Only paths changed by the turn or queued edits count toward 256. Approval checks that edit once, up to 2,000 paths. More files may be read and shared. Local before/after snapshots separately support up to 2,000 dirty paths. Above that, reduce the dirty set or review explicitly. For a missing configuration baseline, approval covers up to 2,000 configuration files on the next edit with `Verifier intent:`. The missed comparison cannot be recovered from HEAD.
- **Evidence:** Send the full measured packet for that rule only. Automatic workers need the complete comparison in one call. For missing evidence or provider limits, use explicit review with evidence pages instead.
- **Reply:** Validate the complete existing reply locally without a second model call. Invalid replies still block.
- **Timeout:** After 10 minutes, Verifier stops that rule and continues with the others. If you choose to retry, a new call gets up to 20 minutes and can spend additional tokens.

## Lifecycle

- On startup, the plugin removes only the retired managed advisor roster block and unchanged generated guidance. It preserves independent advisors and does not inject request guidance.
- `/verifier status` shows the shared mode and tier and whether Automatic applies to this checkout. `--details` includes version, checkout selections, and generation identity.
- OMP's plugin manager owns package installation and removal. Restart OMP to pick up a change.

### Command Usage

`/verifier status --usage` summarizes recorded interactive invocations across projects in the active OMP profile, from the first recorded invocation through the time of the report. Bare `/verifier` is reported separately from explicit `status`, which includes requests for the usage report. Zero means no invocation was observed in that period, not that an option has never been used.

Typing a recognized top-level command and submitting an autocomplete selection count the same way. Opening or navigating completion, unknown commands, headless sessions without a UI context, automatic advisor runs, and direct `omp-verifier` CLI calls are not counted. A count means invocation, not success or authorization: a recognized command with invalid arguments still counts.

Only the observation start and a fixed set of local aggregate counts are stored under `<agent-dir>/verifier/command-usage/`, outside Git checkouts. Collection is best-effort and never prevents the requested command, so a storage outage can leave gaps. Usage collection does not record arguments, project paths, prompts, user or session identities, or individual events, and it does not transmit usage data.

### Runtime Generations

The persistent launcher lives at `<agent-dir>/verifier/omp-verifier.mjs`, outside package-manager replacement paths. Its private `runtime` directory contains an atomic active-generation pointer and independent artifact directories. A generation captures the coordinator, registered verification providers, supplied standards, executable entries, and installed runtime/peer/optional dependencies. Copies have independent contents, not hard links to development or installed files; package-internal symlinks remain internal. Missing required dependencies or a package changing during capture blocks preparation.

A provider can set `omp.verificationDependencies` in `package.json` to the direct dependencies needed by **all** of its checks. For example, `["typescript"]` keeps the installed TypeScript package and its entire installed runtime dependency graph. Include dependencies used by dynamic imports, subprocesses, and platform-specific branches; Verifier does not infer dependencies from source. Each name must be unique and declared in `dependencies`, `peerDependencies`, or `optionalDependencies`. Use `[]` only for checks that need no external packages. Omit the field to keep the full graph.

This declaration narrows only the provider's dependency roots. It does not remove provider files (including helpers, standards, and assets), change which checks are registered, or narrow a package needed transitively by another check. Existing generations are not rewritten.

`/verifier generation prepare` snapshots the installed artifacts without activating them. Preparation and activation validate the content digest, coordinator catalog, semantic contracts, and deterministic-entry syntax. These checks do not replace release tests or prove semantic PASS. `activate <generation-id>` changes the pointer only after validation. `status` exposes generation ID, digest, provider versions, and source installation paths. `npm run reinstall` preserves the existing runtime during uninstall/install, then prepares and activates the remote replacement. A failed install or candidate validation does not replace the active pointer. After an independent provider update, explicitly prepare and activate a generation to adopt it.

Each invocation leases one generation. Later `review`, `evaluate`, and `diagnostics` calls select the original generation encoded in the private request path. Review caches are generation-specific: neither pending state nor accepted results are silently reused by a new generation. Results identify their artifact generation; an old-generation PASS is not proof from its replacement. Project source and captured evidence still undergo the ordinary freshness checks. New invocations through the same persistent launcher adopt the active generation without restarting an already bootstrapped OMP session.

The installed launcher cleans up after `run`, `automatic`, `assess` and `evaluate`. It checks the active generation each time and sweeps older generations on a change of active generation or after an hour. `generation collect` forces a full sweep and reports expired requests, bytes removed from requests and history, retention reasons and removed generation IDs. The latest full sweep or expiry report is in `verifier/runtime/collection.json` under the agent directory.

Reviews are working data, not an archive. Each checkout and generation keeps the current request per check (per file for file-by-file runs), its immediate predecessor when recorded and up to eight diagnostic predecessors. Unprotected completed and pending reviews expire after seven days without review activity. The active runtime, prepared candidates, execution leases, assessments, unfinished batch checkpoints, protected delivery checkouts and uncertain ownership prevent the corresponding cleanup. A surviving lease may protect a child even after its launcher exits.
Older final reviews pinned to a full base hash can predate handoff tracking. If Verifier cannot distinguish one from a live handoff, collection reports uncertain ownership and keeps it. An empty Git ref list at a reused checkout path does not prove release.

The last 128 expiry notices per checkout and generation are kept for up to seven days between sweeps. Older handles may simply be unavailable. Prepare a fresh review of the intended target and scope; expiry never implies PASS or a waiver.

Linux `flock` supplies process-lifetime locking, including kernel release after interruption; no daemon or model runtime is added. Provider dependency closure consumes disk space per retained generation. Installs predating generation isolation may still have live package paths embedded in existing sessions and saved requests. They are not retroactively pinned: finish those reviews with their original coordinator before replacement, or prepare a fresh complete review after adopting this release. Native extension hot reload remains separate; this mechanism changes no models, credentials, advisor cadence, or unrelated sessions.

### Delivery Handoff

Cleanup may remove an edit-owning checkout before native final-yield review starts. The source-lifetime handoff binds a clean committed delivery to its original repository, immutable base/tip, and complete changed paths (including deletions). It does not schedule a reviewer, certify a merge or waiver, transfer semantic requests, or copy dependencies.

```text
omp-verifier handoff prepare --base <actual-delivery-base>
omp-verifier handoff recover <handoff-file>
omp-verifier handoff check <handoff-file> [--lint-budget-ms <milliseconds>] [--reporter text] [--failures-only]
omp-verifier handoff release <handoff-file>
omp-verifier handoff cancel <handoff-file> --reason <explicit-user-reason>
```

Delivery handoff is explicit. Run `prepare` in the clean delivery checkout before removing it, using the actual ancestor base, and preserve the returned `handoffPath` and identity in the transcript. Preparation rejects uncommitted/untracked source; ignored dependencies are not retained. Keep the original checkout if preparation fails.

Preparation pins the delivered tip under a unique Git ref and writes a private handoff record. On initial recovery, the recorded original must be clean, canonical and at the delivered tip. Its ignored environment stays in place. A dirty, moved or foreign original blocks selection; only an absent original permits detached recovery. Once selected, a surviving owned detached checkout remains the review source even if the original path reappears. Recovery validates repository identity, pinned commits, checkout and full changed-path scope.

Preparation alone does not retain previous reviews. Once a check is recorded, its checkout's review evidence is protected until release or cancellation. During execution the coordinator's lease protects its runtime and review data.

Run `handoff check <handoff-file>` from a surviving directory. Once a check is recorded through the installed launcher, use the same Verifier profile to continue, release or cancel the handoff. The coordinator selects the recorded checkout, base and full set of changed paths; caller-supplied paths and verdicts are not accepted. The first check starts a fresh verification. If it returns `PENDING`, complete the assessments in the selected checkout, then run the bound check again. A background job ID means the invocation has not returned: await its result rather than trying to release the source. Missing tools, services or ignored dependencies remain real blockers; the handoff never provisions them.

The reviewer releases its handoff after all applicable assessments finish, before private completion or blocker delivery. Recoverable context is not completion. `release` removes only the owned clean detached verification checkout, when present, and pin; it never removes the original checkout or its ignored environment. Dirty recovered evidence is preserved for investigation. The small receipt remains. Active handoffs have no automatic expiry, so interrupted reviews retain recoverable source until resumed or explicitly cancelled. Only an explicit user waiver/cancellation permits `cancel`; its reason is recorded and neither it nor a merge is a PASS. Released/cancelled records cannot be recovered, and completion-only updates do not reopen finished review.

`check` returns verification results, not a lifecycle receipt. A completed check with no applicable results has nothing to assess. The other successful operations return non-verdict statuses `PREPARED`, `RECOVERED`, `RELEASED`, or `CANCELLED` and exit 0. Invalid syntax exits 2. A source or ownership prerequisite produces `BLOCKED verifier:delivery-handoff` and exit 1. Real check FAIL/BLOCKED/ERROR remains reportable even if disposal also fails.

### Resource Closeout

`verifier:resource-closeout` verifies an explicitly declared final inventory independently of source review. The primary owns resource creation, cleanup authority, project wrappers, and retention decisions. Verifier only observes; it cannot authorize deletion, run cleanup commands, prove an omitted resource absent, or enforce native host settlement.

Use this procedure when resource verification is explicitly requested. Routine post-merge cleanup uses the project's safety checks without preparing a Verifier inventory. The inventory limit measures resources considered for disposal, not the number of changed paths in the PR.

Prepare the baseline **after testing, immediately before destructive cleanup**: run `omp-verifier closeout prepare <declaration.json>` from the surviving repository. If cleanup could disrupt a protected consumer that is still active, retain the affected resources rather than stopping the consumer to clear the check.

The declaration contains `version: 1`, a nonempty `taskId`, absolute normalized `repositoryRoot`, concrete `authorization` evidence, and between 1 and 64 exact `resources`. Every resource has unique `id`, `kind`, `disposition` (`absent` or `retained`), `ownership` (`task`, `protected`, or `unknown`), `ownershipEvidence`, and a concrete `reason`. Only task-owned resources may request absence. Declare protected or uncertain resources as retained, including shared resources whose preservation matters to this cleanup.

Kind-specific fields:

| Kind                                                                  | Required identity                                                                      |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `path`                                                                | Absolute normalized `path`; contents are hashed, never copied into results.            |
| `git-worktree`                                                        | Absolute `path`; both exact Git registration and filesystem presence are checked.      |
| `git-ref`                                                             | Exact fully qualified local `ref`.                                                     |
| `git-remote-ref`                                                      | Configured `remote` name and exact fully qualified `ref`.                              |
| `docker-container`, `docker-volume`, `docker-network`, `docker-image` | Exact `name` (tag for images), Compose `project`, and absolute project `wrapper` path. |

A present Git resource declared absent also requires `delivery`: full `baseCommit`, `tipCommit`, `deliveredCommit`, configured `remote`, and exact remote `targetRef`. The declared tip must match the actual resource. Fresh remote evidence must contain the delivered commit. Ordinary merge ancestry proves delivery; rewritten delivery additionally needs `deliveredBaseCommit` and complete changed-path/tree equivalence. Required objects must already be available locally; Verifier never fetches or prunes. Uncommitted tracked work blocks preparation; untracked/ignored worktree contents require explicit `disposableContents: true`. This is evidence capture, not permission to delete the worktree.

For a delivered dependency-heavy checkout, set `"largeWorktree": true` **on that exact `git-worktree` resource**, alongside `"disposition": "absent"`, `"ownership": "task"`, `"disposableContents": true` and the ordinary delivery proof. Verifier fingerprints all tracked, untracked and ignored files; the receipt records counts instead of enumerating thousands of names. The opt-in allows 16,384 distinct Git paths per checkout and 512 MiB per file. A separate completeness scan visits at most 16,384 subdirectories and rejects entries Git cannot inventory. All opted-in worktrees in one observation pass share 1 GiB of content and 120 seconds; use separate declarations for independently owned deliveries that exceed the combined budget. Incomplete observation still blocks cleanup. Leave the field out for ordinary resources.

For example, a temporary ignored file outside the surviving checkout:

```json
{
  "version": 1,
  "taskId": "issue-123",
  "repositoryRoot": "/work/project",
  "authorization": "Maintainer authorized removal of this task's disposable QA environment",
  "resources": [
    {
      "id": "qa-environment",
      "kind": "path",
      "path": "/work/project-worktrees/issue-123/.env",
      "disposition": "absent",
      "ownership": "task",
      "ownershipEvidence": "Created for this task's isolated QA only",
      "reason": "QA completed; no pending consumer needs this file"
    }
  ]
}
```

Preparation validates the repository and baseline observations, captures Docker wrapper hashes, and returns `PREPARED` with a private `receiptPath`. It is not PASS. Keep that exact receipt; do not edit it. Input and receipt size is limited to 256,000 bytes. Receipt permissions must remain owner-only. Evidence hashes detect accidental changes, not a malicious same-user process that can rewrite the receipt.

By default, each `path` inventory allows 4,096 entries and 64 MiB of file content. Declare the narrowest resource whose disposition matters; routine source review does not require hashing an installed toolchain. If a large artifact **is itself** the resource—for example, a frozen runtime that must remain unchanged—set `"largeArtifact": true` on that exact `kind: "path"` resource. Omit the field otherwise. In each preparation or verification pass, all marked paths share 1 GiB of content reads and 60 seconds of observation time. Each path still has the 4,096-entry limit. Verifier hashes the full contents; an unsupported setting, incomplete read, or exhausted budget yields BLOCKED, not partial approval. The opt-in does not authorize removal.

After primary-owned cleanup through the documented project wrapper, run `omp-verifier closeout verify <receiptPath>`. Each call freshly observes resources and compares authority with the baseline. Retained resources must preserve identity and captured content/configuration; absence is classified as `removed` or `already absent`. Successful retention is `intentionally retained`. Existing disposable resources and damaged preservation are FAIL; unavailable prerequisites or changed repository/remote/Docker authority are BLOCKED. A known failure remains FAIL when another resource is blocked; per-resource evidence preserves both. JSON includes capture/observation timestamps and dispositions. Text supports the ordinary failure-only reporter; successful checks remain silent with `--failures-only`.

A retention failure says **what changed, not what caused it**. For example, if Docker recorded the captured container ID exiting before the first cleanup command, report that ordering. It does not tell you who stopped the container or why. Preserve the failed receipt and compare the exact identity, event times, and cleanup commands. If the identity is gone, report the exception as FAIL, including anything still unknown. Do not recreate its name, omit it from a replacement receipt, or repeat the same check hoping for PASS. Address separately any resources that can still be cleaned up safely.

Docker discovery distinguishes a successful exact absence from daemon/permission/inspection failures. Compose labels establish identity, not disposability. The check captures daemon/context identity, stable configuration hashes, and bounded container mount evidence without exposing environment values. The wrapper must exist at preparation but need not survive cleanup; Verifier never invokes it. Use a real isolated Compose project and its wrapper for release QA, covering disposal and protected resources. Existing/shared/uncertain databases, volumes, containers, networks, and images must not be removed to make a check pass.

Use the exact receipt from preparation and run `closeout verify` after cleanup. Historical `closeout review` handoff IDs remain readable; they do not launch a reviewer.

## Requirement Contract

A quality standard names the expected engineering outcome or invariant and the evidence that establishes it. Diligent verification, correctness, security, and readability are complementary concerns, not a fixed universal ranking or additional checks inferred by Verifier.

A project declares required provider checks with bounded paths in `.omp-verifier.json`. The coordinator selects an applicable requirement even when its provider has no matching path trigger. A missing required provider is `BLOCKED`, and a prepared semantic request is `PENDING` until an assessment is accepted. Automatic edit checks do not satisfy these requirements.

### Findings Reports

A report ID addresses an immutable snapshot containing the exact selected coordinator results. `omp-verifier report show <id>` returns JSON: `groups[].target` records the observed PR/MR identity, target branch, full base and head, and owning root, or `null` for independent work; `groups[].checks[].result` retains check IDs, verdicts, scopes, generation identity, standard, assessment request ID, available structured citations, diagnostics, and next check. `groups[].locations[].findings` points to its originating check by capture ID, with semantic judgments separate from provider findings. Grouping a location never reconciles disagreements or establishes that a provider failure affected the same line as a nearby semantic result. `note` is the exact coordinator text intended for delivery, not a recording of what the native host received.

For `--reporter text` the report shows the readable note and full check blocks. `--evidence N` emits the Nth check's retained evidence string byte-for-byte as UTF-8. A provider might have truncated evidence before the coordinator received it; retrieval cannot reconstruct missing bytes. The installed MSSRT test-alignment provider returns expectation counts and comment-layout diagnostics as prose, not structured observations. Such results stay opaque until the provider exposes authoritative fields; no report infers counts, attribution or a finding ID from the prose. Existing accepted semantic results that predate structured citations retain their original evidence without inferred fields.

For advisor composition, `OMP_VERIFIER_RETAIN_FINDINGS=1` makes the normal command emit a capture ID to stderr for eligible final FAIL/BLOCKED/ERROR results without changing stdout or the verdict. Pending requests, stale results and scoped provider-owned results without freshness evidence are excluded. When no capture ID is emitted, consult the original output. `report compose -` reads a JSON array of groups containing `captures` and, for each delivery group, its observed `target` containing `url`, `targetBranch`, `baseCommit`, `headCommit`, and `repositoryRoot`. It rejects mismatched captured revisions or checkout identity. A target declaration still depends on the advisor's existing live host check; report composition is not an eligibility gate or native advice interception.

Captures and reports are retained locally in the active OMP profile under `verifier/findings-reports`, outside Git checkouts, with owner-only access and content verification on read. These records can contain private paths, source quotations and diagnostic output. Do not publish them or share their contents outside the original scope. Retrieval performs no project or network work. Missing, unsafe, and modified records are unavailable; don't reconstruct them from a screenshot or select another report in their place.

## Manifest Contract

For PR tip and final review, an executable must declare `"executionScope": "changed-lines"`. It promises to check only the ranges delivered in `OMP_VERIFIER_PR_SCOPE` (also when invoking subprocesses), not to check entire files and filter diagnostics afterward. `lineRanges` are head-side lines; `removedLineRanges` are comparison-side lines. Both use inclusive, one-based coordinates. Use `comparisonCommit`, `headCommit` and `renames` to locate the two sources. A file-only or undeclared executable is suppressed if optional and blocked if required. Neither is a pass. These are contracts for trusted providers, not an operating-system sandbox. A local `run` against a commit also accepts `"changed-files"` for checks such as formatting and lint.

For `run --repo` and directory runs, optional `repositoryScope` describes the unit of execution independently of commit `executionScope`:

- `file`: one tracked working file at a time. Model rules default to this; supporting evidence does not expand the finding target.
- `files`: one executable invocation with matching paths in `OMP_VERIFIER_CHANGED_PATHS`. This is the default for scripts with path triggers or `changed-files` scope. The provider owns actual inspection. An oversized selection blocks rather than silently splitting it.
- `repository`: run the script once at the root without a path filter. This is the default for scripts without triggers or execution scope. Use `--repo`, not a directory. Path suppressions cannot narrow a repository-only check.
- `diff`: requires a comparison. This is the default for `changed-lines` scripts. Unsupported comparisons are skipped when optional and blocked when named or required.

Declare `diff` for a rubric that needs a before/after comparison. Multi-file and repository model judgments are not inferred from file passes. Collection results include `collection.target`, `tracked`, `unit` and `paths`. A provider's `N/A` remains visible for coverage. Pending rows carry a compact request path and ID; use `review` for the evidence. Interactive collection output defaults to text; explicit reporter choices take precedence.

An installed plugin package may declare:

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
        "timeoutMs": 30000
      }
    ]
  }
}
```

An entry without `mode` is a package-relative `.mjs` module. The verifier executes it with the active project as its working directory and expects one JSON result:

```json
{
  "status": "PASS",
  "summary": "The requirement is satisfied",
  "evidence": "Observed evidence",
  "nextCheck": "Optional smallest follow-up check"
}
```

`PASS`, `FAIL`, `BLOCKED`, and `ERROR` are final check verdicts. Use `BLOCKED` for an identifiable missing prerequisite or enforced policy limit and `ERROR` for a failed execution or a failed attempt to capture available evidence. Existing providers can continue to return their original three verdicts; no status is inferred from prose. A deterministic entry may return `N/A` with a non-empty summary and exit `0` to identify inapplicable work; the coordinator removes it from both manual and automatic result arrays rather than treating it as approval. Nonzero `N/A` exits are `ERROR`. Valid structured `FAIL`, `BLOCKED`, and `ERROR` results survive nonzero exits when stderr is empty. Invalid manifests, duplicate IDs, path traversal, missing entries and missing prerequisites are `BLOCKED`. Oversized stdout or stderr is `BLOCKED`: reduce output and retry. Timeouts, other non-zero exits and malformed JSON are `ERROR`. This deterministic non-verdict does not extend the semantic assessment status vocabulary.

“All checks” means all valid checks explicitly declared by installed plugin manifests. It does not mean scanning remote repositories, guessing from tool names, or running package-maintainer `scripts/verify-*.mjs` files. Verification entries are trusted installed code, not a sandbox; the verifier accepts no model-supplied command or executable path.

Use `/verifier checks` to list installed checks. Select a target and optionally one exact rule ID with `/verifier run [latest|<commit-hash>|<file>|<directory>|--repo] [--rule=<provider:id>]`. The CLI uses the same arguments with `omp-verifier run`. For example:

```text
/verifier run latest
/verifier run src/module.js --rule=publisher:check-id
omp-verifier run src/module.js --rule=publisher:check-id
```

Verifier itself declares the project-lint manifest. An isolated package directory without compatible manifests reports no usable checks from `/verifier checks` and `BLOCKED` from `/verifier run`. Installed checks with no applicable work produce no verdict (`N/A` for `run`).

`checks` returns check metadata and `blockedResults` without executing entries. `run` returns a result array. Both default to JSON and support `--reporter text`.

## Delivery Scope and Proof Reuse

For automatic review on a published PR, the default comparison is the tip’s first parent, restricted to PR paths. `automatic --base <actual-PR-base> --final-review` instead covers cumulative hunks from the merge base. `--full` selects all applicable checks without changing the comparison. Before merging, require the final scope at the current target, base and head; a tip-only verdict is not interchangeable.

On a routine GitHub tip review, pass `--github-pr <url>` and `--target-branch <name>` together. Verifier confirms the open PR and exact target, base, and head before preparing checks. With that identity bound, a base ref and its resolved SHA can reuse the same current semantic request. A different PR or target cannot reuse it, even when both point to the same commits. A reused PENDING request is not proof of reviewer pickup or a verdict.

If the task handoff was corrected and the maintainer requests another assessment of the same tip, repeat `automatic` with `--fresh` and the same base and target options. Pass the correction to the named reviewer. `--fresh` prepares a new request, not an approval. The earlier assessment remains historical. Neither a manual file assessment nor a tip assessment supplies cumulative PR approval.

Optional matches marked viewed by the authenticated GitHub account are skipped, not passed. Without a complete matching viewed-file list, the usual tip scope applies. Required matches, explicit file reviews, `--full` and `--final-review` retain their scope.

For a GitHub final review, pass both `--github-pr <url>` and `--target-branch <name>` to identify the PR. After a changelog-only fixup, assertion-focus and fixture/API checks can present the previous accepted assessment as supporting evidence when the material inputs still match. The new request needs its own assessment. Use `review <request> --reporter json` for the full packet, or `automatic --fresh` with the same final scope to start without prior evidence.

Reuse requires current checkout, scope, provider, and captured evidence; a retained result cannot approve different source or clear another check's failure.

### Interrupted Verification

Rerun `run`, `automatic`, `lint`, or `handoff check` with the same scope in the same working directory. No job ID or resume flag is needed. A private journal retains completed executable PASS results and supported project/language lint groups from an unfinished run. A command interrupted before returning runs again from its beginning. Failures and blockers are checked again, not converted to successes. Resource closeout always makes fresh observations.

A saved semantic request ID is a pointer, not a verdict. The semantic coordinator validates the current request and evidence before restoring it. Continue with `review --resume` in the owning checkout. Completing the coordinator run retires its restart journal, even if a named reviewer still owes an assessment. An explicit full check after a completed run stays fresh.

Changed Git-visible source, delivery base, selected scope, runtime or options invalidate saved work. An overlapping invocation does not read or overwrite the active invocation's journal. If proof is unavailable, Verifier runs the checks normally. Use `--fresh` when inputs outside that identity change, such as an external service or ignored dependencies. Timing history is never used as proof.

### Run Timings

`/verifier timings` and `omp-verifier timings [--reporter text|json]` show recent `run`, `automatic`, `lint`, and `handoff check` runs, newest first, for the invocation's working directory. Read history from the same directory, even when a handoff selected a different checkout. Compare like runs and check IDs: different inputs, generations or outcomes can explain a timing change. A slow sample or a change from PASS to FAIL is not itself proof of flakiness.

`omp-verifier timings --rules --reporter text` reads one-shot attempt history for the checkout without starting a reviewer. Each dispatch that returns to the coordinator contributes one wall-clock duration, including failed attempts, retries and superseded requests. It excludes time before dispatch and is not inference time. Reusing a verdict or finding an occupied lease does not add an attempt. `ERROR` means the attempt did not produce an accepted verdict or an observed supersession. Abruptly killed coordinators, old releases, and pruned records are not backfilled.

Run the report at the checkout root. It covers attempts started in the last 90 days, stored in one private SQLite database per agent profile and separated by checkout. Recording an attempt prunes expired rows at most once per UTC day. Reading a report never creates the database or runs cleanup. Existing run timings are separate and unchanged.

Timing percentiles use nearest rank; they include retries, not just successful verdicts. Input, output, cache-read and cache-write totals cover only attempts with observed session usage. Read them alongside the coverage count; missing usage is not zero. The report groups by rule, not by model, version or input size. Compare like workloads before assigning a cost label. The report neither forecasts deadlines nor changes tiers.

To answer “did these checks restart?”, use `/verifier timings <run-id|full-head-sha>` or `omp-verifier timings --explain <run-id|full-head-sha> --reporter text`. The explanation compares retained invocations in this directory, grouping requests by check. Repeated appearances of the same handle are not new reviews. A linked successor says why evidence changed; an initial request in another generation has no such link. A later head or different confirmed target is not evidence about the selected review's outcome.

The summary covers the selected run and its linked same-scope requests, or all matches for a head. It separates the latest timestamped assessment from reviewers observed holding a request lease on Linux. No confirmed lease means activity is unknown, not that work stopped. Verifier cannot link those requests to an enclosing OMP job; check that job in OMP for completion.

Capture time measures preparing evidence. The interval to a recorded assessment can include waits between operations; the last recorded operation is not a live progress signal. Reading the explanation neither resumes a reviewer nor approves a result.

For a slow prompt or session start, inspect the affected OMP process's local debug log rather than adding up check durations:

```sh
jq -c 'select(.message == "verifier.startup-timing" or .message == "Agent start prepared" or .message == "ui.loop-blocked") | {timestamp, pid, message, phase, durationMs, attempts, hooksMs, blockedMs, cause}' "$log"
```

Set `log` to the process's file under `~/.omp/logs/`. Each `verifier.startup-timing` record measures one Verifier callback: `extension_load`, `session_start`, or `before_agent_start`. Read `durationMs` on the `before_agent_start` record to see how long Verifier spent on that prompt. Elapsed time includes waiting; it is not CPU use or keystroke latency.

Compare records for one prompt in one PID. For example, in a controlled OMP 19.2.1 run, Verifier reported **56 ms** for `before_agent_start`, a second extension's deliberately delayed prompt hook reported **750 ms**, and the next `Agent start prepared` record showed `attempts: 1, hooksMs: 808`. Attributing all 808 ms to Verifier would misdiagnose that delay. For an editor freeze, inspect the host's `ui.loop-blocked` sample instead. Missing debug records (including from an older running process) do not mean zero time.

`automatic --progress` writes observed check transitions to stderr, including when Bash captures output without a PTY. Without the flag, progress is enabled only if stdout and stderr are both terminals. With `--model`, PENDING means prepared. RUN starts at reviewer dispatch, not at selection. Up to two independent reviews run concurrently. The terminal refreshes every second. Pipes report changes and refresh at 15-second intervals. Page counts describe delivery to this reviewer, not comprehension or inference. Activity is unknown until a receipt arrives. Results appear as reviews finish. In a multi-review run, progress marks passes as provisional and announces any withdrawals. The final report keeps selection order and rechecks earlier passes. Interrupting the command stops new dispatches. Use `diagnostics` to inspect the last coordinator operation without starting another review. Progress never changes reporter stdout or exit status.

For an explicit CLI review, use `automatic --progress` to see check activity and provisional findings. It can show current executable advice while a sibling check is still running, without inserting another message into the conversation. An opaque correlation key distinguishes overlapping calls. Timing history does not store the finding text. A missing display does not stop verification; interim advice is not a final verdict.

Use the run ID to distinguish overlapping invocations in the same checkout. Each executed check records `startedAt` and, where enforced, `timeoutMs`. `STARTED` means its start was observed but its return was not. Time since that observation is not proof that the child is alive, stalled, or past an enforced deadline. Wait for the original invocation if you have its live job handle; without terminal output or a confirmed job, the outcome is unknown. An observed executable timeout is `ERROR` with `timedOut: true`. Semantic `PENDING` means preparation returned: use the review request and its diagnostics to resume, not a process timeout.

For standalone `lint`, `timedOut: true` means at least one lint group exhausted the shared budget. Another group's observed violation still makes the aggregate verdict `FAIL`. A lint group reaching its internal deadline does not mean its enclosing executable timed out.

`coordinatorMs` measures elapsed verification work, including discovery and selection, from the command handler to its results. It excludes launcher startup, rendering, and later advisor work. A check's `durationMs` covers its actual invocation, including semantic preparation or proof lookup; checks run in parallel during manual verification, so do not sum these numbers. A selection-only diagnostic has no measured check time. A missing coordinator finish can mean the process is still running, was interrupted, or could not save its final observation.

When the coordinator observes `SIGINT` or `SIGTERM` during verification, timing history reports `cancellationSignal` and `cancelledAfterMs`. This is elapsed time until interruption, not time to a verdict. Compare cancellation counts alongside completion times: dropping slow, cancelled attempts can make a check look faster than it is. A process killed without an observable signal handler (for example, by `SIGKILL`) leaves an unknown finish, not a confirmed cancellation.

`fullRunMs` is the elapsed interval through the coordinator finish and the last observed accepted assessment for its exact pending request IDs, whichever is later. A later verdict adds `finalStatus` without overwriting the original `PENDING`. An unresolved, renewed, or no-longer-retained request without matching completion evidence leaves the interval unknown. This clock can include waiting between commands; it does not measure model inference, UI activity, or native advisor settlement. Use [review diagnostics](#review-diagnostics) to inspect a single pending request.

Timing history is best-effort and owner-local under the agent directory. If that directory is inside a Git checkout, Verifier skips timing writes so they cannot change the source being reviewed. The default report shows 10 runs; `timings --limit 50` shows up to 50 from the current directory. Across all directories Verifier retains at most 500 runs and 500 semantic completion markers. History contains no source paths, finding text, command arguments, or output. Reading it does not evaluate a request or change any verdict.

### Review Diagnostics

Use `omp-verifier diagnostics <request-file> [--reporter json|text]` or the read-only `readSemanticDiagnostics({ cwd, requestPath })` export from `omp-plugin/semantic-diagnostics.js` to inspect the current request for that check. The command reports requested/current IDs, whether the supplied handle was superseded, selected path/selector counts, selection and renewal reasons, current phase, payload bytes, page count, unique/repeated deliveries, next unread page, batch progress, and cached terminal status. It never exports source, file paths, prompts, credentials, assessment quotes, or command output. Unavailable diagnostics return a source-free `BLOCKED` result in JSON. If the CLI rejects a malformed request filename, it prints retry instructions and exits with code 2.

For a pending `currentId`, `pickup: "running"` means the one-shot assessor holds the exclusive lease on this request at inspection. It does not measure model activity. `unconfirmed` means the request was prepared but the CLI could not confirm an owner, including on hosts without readable Linux procfs. Report **queued** only when the originating OMP session independently acknowledges a native job for this exact request. A background Bash notice, page count, or missing lease is not that acknowledgement. Terminal records have `pickup: null`. Read `status` for the verdict and `settlement` for the completion time and reviewed scope.

An older handle resolves to a successor only across retained renewals of the same delivery scope, revisions and target. A separate preparation, changed target or missing link returns `UNKNOWN` with no current ID or settlement. Inspect the newer handle separately; an identical commit is not proof that two requests reviewed the same PR.

When an ordinary tip replaces the preceding request, the renewal reason can identify a change in PR confirmation, PR identity, or target branch. This explains a sufficient reason not to reuse that request; it does not establish who reviewed it or whether other inputs also changed. Independent fresh preparation does not attribute a target mismatch.

For a matched handle, `lineage` describes the current request and up to eight predecessors, newest first. To inspect costs for a replacement that does not match your handle, query the replacement by its own ID. An independent fresh preparation starts a new lineage. A missing capture is marked `not-recorded`, and `unavailablePredecessor` identifies the first omitted link when older history was not recorded or exceeded retention. Neither means zero deliveries.

Each recorded entry includes request ID, its incoming renewal reason, runtime generation ID and pinned scope where available, and packet costs. `packets` reports the latest delivered view for each batch (or whole review), plus the active view if it has no receipts. Superseded packet views within one request are aggregated separately under `earlierPackets`. `pages` counts available pages, not deliveries; `uniquePages` plus `repeatedPages` counts what the coordinator actually delivered. The top-level `progress` is still for the current active packet; don't add it to the lineage's packet costs.

For a matched request, both reporters show `settlement` for the accepted result of `currentId`. `settlement.completedAt` is the recorded completion time in ISO 8601 UTC; compare it with the launcher's deadline to tell whether the result was already recorded. That comparison cannot establish which launcher produced the result or whether a notification was delivered. `settlement.scope` identifies the scope mode and, where recorded, the review kind (`commit` or `final`), head, delivery base and actual diff comparison commit. A head recorded for workspace changes does not turn them into a commit review. Pending requests have `settlement: null`; unavailable fields in an accepted result are `null`, such as commits for a non-delivery check.

The installed launcher uses the request's original Verifier generation. Requests from generations that predate `settlement` or `lineage` retain their original diagnostics format; updating the plugin does not retrofit those fields.

Diagnostics observe saved state; they do not reconcile delivery scope, validate source freshness, acknowledge a page, renew a request, or authorize completion. `freshness: "not-checked"` applies even to a cached PASS. Continue through `review` and `evaluate` for authoritative freshness and assessment. A poll during an operation can show the last saved progress, not the operation's eventual result; this is not a live busy indicator or advisor-completion event.

`nextAction` describes the reviewer's obligation, not a running job: `resume-review`, `recover-context`, or `evaluate`. A current terminal request has no next action (`null`). Never submit a draft against a superseded handle.

To continue an interrupted review, run `omp-verifier review <request-file> --resume --reporter text` in its owning checkout. It returns one page: the first not yet delivered for the current evidence and batch, or the last page with assessment instructions if all were delivered. Delivery is not proof that the present reviewer read a page; revisit earlier pages if needed. If the PR now targets a different parent, verify against its actual base instead of carrying the predecessor's receipts forward. Neither diagnostics nor watching files drives a review.

`wallAgeMs` measures capture start to observation, frozen at an accepted terminal result or, for a pending predecessor, at the start of its successor's capture. `coordinatorMs` sums measured successful locked operation bodies, including capture and validation; `captureMs` is the capture portion, not an additional duration to sum. `unclassifiedMs` is the remaining elapsed interval. It includes uninstrumented work, lock waits, inter-call gaps, rendering, and scheduling; it is not a measurement of model inference. The successor starts its own counts and timing. Older requests may have unavailable timing fields. Timing instrumentation does not change evidence page fingerprints.

Selection reason describes request creation, not a later caller reusing it. A changed context selection records `context-enrichment` and discards old receipts even after all prior pages were delivered. A successful reuse retains identity and coverage instead. Changed scope/provider/policy preparation names that combined invalidation class without claiming which individual input caused it.

The coordinator exposes these observations, but native OMP/UI integration must consume them to replace an old activity label or show review completion. Verifier does not change that host surface, advisor cadence, or model configuration.

## Project Lint Catalog

`verifier:project-lint` separates discovery from execution. Its maintained catalog targets five language families evidenced in the maintainer's projects, not every available linter:

| Family                | Supported tools | Existing project signals                                                                                                                                         |
| --------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JavaScript/TypeScript | ESLint, Oxlint  | ESLint configuration or `package.json` `eslintConfig`; `.oxlintrc.json` or `oxlint.config.ts`; existing simple lint scripts                                      |
| Ruby                  | RuboCop         | `.rubocop.yml` or a Gemfile declaring RuboCop                                                                                                                    |
| Go                    | golangci-lint   | `.golangci.yml` or `.golangci.yaml`, owned by the Go module/project                                                                                              |
| Python                | Ruff, Pyflakes  | Ruff configuration (`ruff.toml`, `.ruff.toml`, or a `pyproject.toml` Ruff section); an explicit Pyflakes binding or simple `pyflakes`/`pyflakes3` package script |
| Shell                 | ShellCheck      | Shell source plus an installed ShellCheck; optional `.shellcheckrc`                                                                                              |

For an open PR, `automatic --base <actual-PR-base>` checks committed hunks in the published tip’s first-parent diff. `--final-review` selects the cumulative PR diff instead. Neither mode runs the file-based project linter. Keep the actual PR target for stacked branches; do not pass `HEAD^` as a substitute PR base. A missing comparison, dirty selected file or failed Git inspection blocks review. CLI calls with explicit draft paths remain manual file-scoped audits; they do not certify a published head.

When a changed heading or declaration needs context, `review <request> --surrounding 'present:src/module.js#L12'` asks for up to three adjacent unchanged lines on either side of changed line 12. Use `deleted:` for the comparison side. The selector reads pinned source, not the working tree. Cite these lines as supporting evidence; they do not expand the set of valid findings. A current blocked review can be reassessed on the same revisions when the selector supplies genuinely new evidence. Recovery prepares a request, not a passing verdict.

For a commit, final review or explicit file with a Git HEAD, `review <request> --find-support 'createClient'` returns up to 32 path and line locations matching a literal (up to 256 bytes). Narrow a broad search. These are leads, not citable evidence or a page receipt. The one-shot reviewer can follow a relationship required by the rule, then request exact ranges or, for another changed path in a commit or final review, its before/after hunks with `--context`. If required evidence remains unavailable, report BLOCKED with the attempted lookup and reason.

An explicit file review checks the selected working file. Supporting ranges use other tracked files at the original HEAD, not uncommitted versions. If HEAD moves or supporting content differs, prepare a fresh review or resolve the discrepancy first.

For a distant implementation or test assertion, `review <request> --supporting-range 'src/client.js#L48-L61'` reads a bounded excerpt from a regular tracked text file at the pinned head. The path need not have changed. Name the lines needed for the verdict; the reviewer does not acquire authority to report unrelated findings in that file.

In a manual file-scoped delivery audit, a linter must accept exact files without changing project policy or bypassing a required wrapper. Appending paths to `eslint .` still targets the entire directory. A simple supported script can be narrowed by replacing its source selection and preserving its options; an unsafe or opaque command is not run. A recognized lint configuration is an input: changing it alone does not trigger lint over the rest of the project.

Outside PR mode, automatic calls without a base accept explicit changed paths, including new untracked source. `run` checks uncommitted changes when present and the latest commit otherwise. The broader project discovery, script and wrapper behavior below applies to explicitly authorized wider verification, not as fallback from scoped PR lint.

Discovery prefers project-installed tools and environments, then existing PATH tools. Availability alone does not select an alternate linter. An explicit binding selects its declared supported tool before script/configuration discovery; otherwise a supported package script selects the tool and retains its existing source scope and warning policy. Conflicting tools in package scripts, or multiple tool configurations without a script selection, remain BLOCKED rather than silently dropping checks. Package execution honors `packageManager`, then existing pnpm, Yarn, Bun, or npm lockfile conventions. Native execution uses non-fixing tool modes; Ruby projects with a Gemfile use Bundler. Vue requires the selected linter's existing project support; CSS/style linting and unlisted tools remain outside the catalog.

Recognized Ruff package scripts must explicitly use `check --no-fix`; golangci-lint scripts must use `run --fix=false`. A missing fixing flag alone is insufficient because project configuration can enable mutation. Oxlint fixing, initialization, and metadata-only modes cannot establish lint verification. Unsupported scripts remain BLOCKED: an explicit binding can describe a real supported tool behind an existing wrapper, but cannot make an unsupported linter supported or relabel it as ESLint. A separate declared project check supplies its own evidence without clearing an applicable built-in catalog blocker.

If a project has a `bin/dev` or `dev` wrapper, Verifier does not guess its arguments or bypass it with a host command. The project may declare the existing trusted command in `.omp-verifier.json`, for example:

```json
{
  "lint": {
    "commands": {
      "javascript": {
        "tool": "eslint",
        "command": ["./bin/dev", "lint"]
      }
    }
  }
}
```

Bindings are argv arrays owned by the repository; they execute from the declaring configuration's directory. They attest which supported linter the wrapper runs and must preserve its non-fixing scope, rules, warning policy, and exit-code contract. Verifier cannot inspect tooling inside an opaque container wrapper; its invocation result establishes availability. Command strings, shell evaluation, installer/download commands, and fixing flags are unsupported. Unknown wrapper or complex/quoted script syntax requires an explicit existing command binding rather than automatic configuration changes.

Pyflakes needs explicit selection because it has no project configuration file. For an existing Python environment, declare `lint.commands.python` as `{ "tool": "pyflakes", "command": ["python3", "-m", "pyflakes"], "appendPaths": true }`. A project using Debian's `pyflakes3` executable or an existing container wrapper declares that actual argv instead. Verifier neither installs Pyflakes nor creates a wrapper. Oxlint projects may keep a simple script such as `"lint": "oxlint --deny-warnings ."`; it executes through the project's package manager without replacing Oxlint, changing warning policy, or narrowing the full-project command.

### Go Module Lint for Working Files

Go analyzes packages, so checking a single file without its siblings can report missing definitions. By default a file-only check stays BLOCKED. To check a wider scope separately, run `omp-verifier lint --budget-ms 60000 path/to/file.go` from the repository root. If the command isn't on `PATH`, substitute `node ~/.omp/agent/verifier/omp-verifier.mjs` for `omp-verifier` in the default profile. That result does not clear a file-only blocker.

To use the whole module for working-file selections and automatic edits, put this binding in `.omp-verifier.json` beside that module's `go.mod`:

```json
{
  "lint": {
    "commands": {
      "go": {
        "tool": "golangci-lint",
        "command": ["./bin/dev", "lint", "go"],
        "scope": "module"
      }
    }
  }
}
```

Use your existing non-fixing module wrapper or `["golangci-lint", "run", "--fix=false", "./..."]`. Do not append paths. Each selected module runs once, and findings in unselected siblings count. A successful interactive report shows the first three modules with command previews and counts any others. Nested modules need their own binding. This permission does not widen commit, collection or PR checks.

Keep wrapper inputs inside the module and write logs or caches outside it. Changes to other module files, including ignored files, can invalidate a result. For auxiliary files, Verifier checks metadata without reading their contents or following symlinks. Use a regular file for `.omp-verifier.json`: reading the binding can follow a symlink. Verifier does not track external dependencies, symlink targets outside the module or Git internals. If the bounded inventory cannot be captured, the check stops rather than reporting a pass.

### Selected Paths Through Existing Bindings

Opt a trusted binding into path forwarding with `appendPaths: true`. For example, an API package's `.omp-verifier.json` can declare:

```json
{
  "lint": {
    "commands": {
      "javascript": {
        "tool": "eslint",
        "command": ["../bin/dev", "lint", "api", "--"],
        "appendPaths": true
      }
    }
  }
}
```

Each selected existing source is appended as one argv entry relative to the declaring configuration's directory, which is also the command's cwd. Thus repository path `api/src/selected file.ts` reaches that API binding as the single argument `src/selected file.ts`. An inherited root binding instead receives `api/src/selected file.ts` from the repository root. Option-looking relative filenames receive a `./` prefix. Paths outside the owning checkout are rejected before invocation. Verifier does not insert a delimiter into opaque wrapper syntax: the trailing `--` above is a project-declared argument, and the wrapper must support it.

The wrapper must preserve non-fixing rules and warnings and run only the supplied sources. Missing prerequisites remain BLOCKED and selected-file violations remain FAIL. Outside PR mode, configuration edits can expand to current owning-project sources. Omitted or false `appendPaths` preserves fixed argv in that mode. Existing full-project bindings and npm execution wrappers remain available for deliberately broader checks; appending filenames or increasing the timeout is not authority to run them on a PR.

### File-scoped ESLint in Docker Compose

For a running Compose service whose working directory maps to the declaring package in this checkout, set `lint.commands.javascript` in that package's `.omp-verifier.json`:

```json
{
  "tool": "eslint",
  "command": ["docker", "compose", "exec", "-T", "api", "./node_modules/.bin/eslint", "--max-warnings", "0"],
  "appendPaths": true
}
```

Use the service name for that package and either `eslint` on its PATH or the local binary shown. For file and PR checks, Verifier preserves supported ESLint options, adds `--no-fix --` and forwards only selected package-relative filenames. Do not include a fixed target such as `.`. This binding requires a running service and never retries on the host. Use it only if the project supports direct Compose execution with the same lint policy.

### Disposable Compose Forwarder

If `bin/dev` owns disposable runs, bind `["../bin/dev", "lint", "api"]` with `tool: "eslint"` and `appendPaths: true` in `api/.omp-verifier.json`. The service must mount this checkout and run in the API package. Use a package `lint` script of `eslint` or `eslint --max-warnings 0` (any nonnegative integer), without `prelint` or `postlint`.

For scoped checks Verifier recognizes this exact opening of `bin/dev` (replace `api` in both places for another service):

```sh
#!/bin/sh
if [ "$1" = lint ] && [ "$2" = api ]; then
  shift 2
  exec docker compose run --rm --no-deps -T api npm run lint -- --no-fix "$@"
fi
```

Other commands can follow `fi`. Verifier calls the wrapper from the package, adding `--` before selected filenames. It does not start dependencies or require an existing container. A different dispatcher remains BLOCKED. If Verifier displays a manual command, check it against the project instructions before running it. If the filenames cannot be forwarded safely or the complete command would exceed the output limit, use the project's documented procedure for linting selected files or change to a supported binding. Manual success is not a Verifier PASS.

### Composing npm Scripts with an Execution Wrapper

When the repository wrapper can execute a supplied command, declare `lint.executionWrapper` in the owning package's `.omp-verifier.json` instead of repeating npm's lint invocation in a language binding. For example, `api/.omp-verifier.json` can contain:

```json
{
  "lint": {
    "executionWrapper": ["../bin/dev", "exec", "api"]
  }
}
```

For a supported ESLint `lint` script, Verifier invokes `../bin/dev exec api npm run lint -- --no-fix` with cwd `api/`. The wrapper receives each prefix argument followed by `npm`, `run`, the discovered `lint` or `lint:*` script name, and ESLint's `--`, `--no-fix` arguments as separate argv entries, never shell text. The executable is resolved relative to the owning package; remaining relative arguments and the script's paths use that same working directory. A web package declares its own prefix, such as `["../bin/dev", "exec", "web"]`, and runs from `web/`. Declarations are not inherited from an ancestor package.

The project must supply that command-execution entrypoint; `exec` and service names above are examples, not discovered Docker syntax. The wrapper owns container routing, working-directory mapping, and existing non-fixing execution; Verifier neither starts application dependencies nor requires host npm, host ESLint, or container configuration inspection. The discovered script must directly invoke the catalog's supported tool without fixing flags or shell composition. The existing stricter Ruff/golangci-lint script requirements still apply. This composition currently supports npm only; other package managers remain BLOCKED rather than silently switching runtimes.

Fixed `lint.commands.<family>` bindings retain precedence and their original argv meaning. Execution wrappers preserve the package script's existing source scope, rules, warning policy, and exit codes; they do not append selected paths or turn `eslint .` into changed-file lint. Editing the declaration selects the owning project's current source. The declaration is a repository attestation that the delegated environment retains meaningful lint configuration and does not fix files, including npm lifecycle scripts. A missing executable is BLOCKED. For any configured binding or execution wrapper, exit 0 is PASS. Only a completed exit 1 with recognized findings is FAIL. All other unsuccessful exits are ERROR, even if diagnostics appeared before termination. Projects needing a fixed `bin/dev lint` entrypoint rather than command execution can keep the binding above.

Verifier recognizes default stylish diagnostic rows (including color) and complete JSON or JSON-with-metadata reports containing findings. Pyflakes findings require its file/line/column diagnostic format. Oxlint findings support default, agent/line, stylish, and complete JSON reports; the tool's own warning policy determines whether findings cause failure. Verifier retains the command and bounded output for investigation. Custom formatters, redirected diagnostics, or JSON mixed with wrapper prose may remain unverified. Other directly discovered tools retain their native exit-code contract. No failure is converted to PASS.

Verifier reports `BLOCKED` when it establishes missing or unsupported tooling, configuration or invocation prerequisites. A started wrapper that cannot load its delegated configuration reports `ERROR` unless Verifier independently establishes a prerequisite or a violation. Diagnostic prose alone does not establish a prerequisite. Verified violations are `FAIL`; executed applicable success is `PASS`. Combined evidence retains each language/project outcome: any FAIL wins, otherwise a signal, an unsuccessful exit without a verified finding or established prerequisite, or an interrupted command yields ERROR, a group that never started for lack of budget remains BLOCKED, then a BLOCKED prerequisite wins, otherwise applicable commands pass. No applicable work returns the deterministic `N/A` non-verdict and therefore no selected result. Diagnostic output is bounded, retaining all group status headings and marking shortened detail. Discovery never installs tools, creates configuration, starts services, or changes model routing. Extend the small catalog when a concrete project requires another tool, not by assuming unsupported tooling is absent.

### Recovering Slow Whole-Project Lint

By default, automatic project lint shares 100 seconds across discovery and sequential project commands, with a 120-second outer timeout. Increasing the calling shell's timeout alone does not extend that internal budget.

When the budget expires, distinguish commands that finished from one interrupted in flight and any that never started. Automatic PR lint does not expand a manifest change into a whole-project run. Outside that mode, a configuration change can select whole-project lint even when no source file changed. A timeout leaves that work unverified; it neither proves a violation nor clears findings from a completed group.

For a known slow project, supply the budget on the full verification itself:

```sh
omp-verifier automatic --full --worktree --lint-budget-ms 600000
```

For an eligible delivery handoff, use `omp-verifier handoff check "$handoff_file" --lint-budget-ms 600000`. The handoff still supplies the complete pinned scope; a previous lint result does not replace this run.

The budget is a whole number from 1 through 600000 milliseconds. It applies once, across all selected lint groups, with another 20 seconds for the lint subprocess to start and return its result. Allow enough time for the other selected checks too. This neither forces lint to run nor skips any checks: selection, suppression, project wrappers, other check deadlines, and combined reporting are unchanged. The run executes applicable lint on the current source rather than reusing an earlier result.

To retry lint alone, run the packaged CLI in the same owning checkout with the complete original lint-selected path list:

```sh
omp-verifier lint --budget-ms 300000 api/src/changed.ts web/src/changed.vue --reporter text
```

Replace the example paths with every path selected for the original lint check, including relevant configuration edits. The budget is an integer from 1 through 600000 milliseconds, shared by the entire recovery invocation. Both the budget and explicit paths are required. Give the calling shell enough time to allow the requested budget plus discovery/startup overhead. This standalone command avoids the manifest's outer timeout without changing automatic verification, persistent configuration, or `/verifier run`.

Recovery reuses existing discovery, fixed argv bindings, and npm execution wrappers. It does not bypass `bin/dev`, provision tools, change rules/warnings, append paths to whole-project commands, or convert selected-file checks into full-project proof. A fixed `bin/dev lint api` / `bin/dev lint web` binding or `eslint .` script still checks its whole project; `appendPaths` and native changed-file commands retain their narrower scope. This is an explicit lint execution, not automatic requirement/suppression selection. It reruns the supplied selection rather than caching an earlier project's PASS or resuming a killed process.

Do not use standalone lint recovery to widen an automatic PR check. Retry the scoped invocation or report its missing prerequisite. A manual command that runs a whole-project script requires an explicitly requested broader scope.

JSON result arrays and text use `verifier:project-lint`. Completed project outcomes remain in combined evidence alongside the failed/timed-out command. An interrupted lint command is ERROR. A group that never started because its budget expired or a prerequisite was missing is BLOCKED; recognized lint findings stay FAIL; PASS requires successful completion of all applicable commands. `--failures-only` hides successful results, and no applicable work produces no result, not PASS. A later recovery result is new evidence for that checkout and scope; it does not rewrite the earlier timeout.

## Agentic Standards Contract

Publish semantic rules through the installed provider's `package.json`, under `omp.verifications`. For example:

```json
{
  "omp": {
    "verifications": [
      {
        "id": "publisher:check-id",
        "label": "Boundary ownership",
        "description": "Checks whether a module owns a meaningful responsibility.",
        "mode": "agentic",
        "contract": "./verifications/boundary-ownership.json",
        "pathTriggers": ["src/**/*.js"],
        "cost": "medium"
      }
    ]
  }
}
```

Use a lowercase `namespace:name` ID, a nonempty label and description, and a package-relative `.json` contract. `pathTriggers` is an optional nonempty list of project-relative glob patterns for applicability. Recognized `cost` values are `low`, `medium`, and `high`; recognized `recommendedUse` values are `routine` and `manual`. They are selection metadata, not consent to send evidence. An agentic entry must omit `entry` and `executionScope`; an executable check uses the [manifest contract](#manifest-contract) instead. There is no separate YAML rule format.

The referenced JSON contract uses version 1:

```json
{
  "version": 1,
  "standardId": "publisher:check-id",
  "source": "./docs/standard.md#boundary",
  "gold": "Each changed boundary owns a meaningful invariant or independently changing responsibility.",
  "requiredContext": ["changed-code", "callers", "siblings", "project-guidance"],
  "rubric": [
    {
      "id": "boundary-ownership",
      "question": "Which current source demonstrates the boundary's meaningful ownership?"
    }
  ]
}
```

`standardId` must match the manifest ID. `source` identifies a maintained file and optional Markdown heading fragment inside the installed package. Contract and source paths are checked after realpath resolution; unsupported modes, versions, context types, missing sources, or invalid fragments are BLOCKED with the actual check ID. `requiredContext` must be nonempty and contain unique values from the four shown above. `rubric` must be nonempty; each item has a lowercase identifier (`a–z`, `0–9`, and hyphens, starting with a letter or digit) and a nonempty `question`. The provider owns policy and its quality standard/rubric; the runtime does not derive semantic policy from arbitrary prose or metrics.

In an explicit file review, the selected file is review source even if Git reports no changes. `changed-code` refers to that selected source; `callers` look for plausible references in bounded project source, `siblings` supply nearby source in the selected file's directory, and `project-guidance` supplies applicable project instructions. Caller discovery is heuristic, not a call graph or proof that no caller exists. Use `review <request-file> --context 'src/sibling.js#L10-L30'` for a known material passage, or `--caller-context 'scripts/runner.js#L1-L30'` for real runtime entrypoint evidence. These selectors do not add finding targets. Findings in unchanged context must identify a cited selected file and explain the regression it introduced; unrelated findings are rejected. Commit and final delivery reviews retain their separate pinned-hunk and supporting-selector limits.

**Versioned terminology migration:** version 1 still requires `gold` in provider contracts, review payloads, and result `standard` objects. It means quality standard; it is not an optional alias. This release changes readable labels and prompting, not that wire protocol. Version 2 with `qualityStandard` is planned, not supported or activated:

1. Inventory every declared provider and direct request/result consumer before cutover, including project-owned providers. The known supplied provider is MSSRT; its [terminology release #528](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/issues/528) deliberately retained version 1. Coordinate the paired runtime/provider work through [Verifier #137](https://github.com/klondikemarlen/omp-verifier/issues/137), preserving standard IDs, sources, required context, rubrics, project precedence, suppressions, freshness, and statuses.
2. Prepare matching reviewed runtime and provider releases, migrate all direct consumers and fixtures to the version-2 field, and specify their minimum paired versions and installation order. Require a verified paired upgrade before a new OMP process assesses version-2 contracts; do not publish a one-sided rename that leaves installed required checks BLOCKED. No indefinite dual-name shim is planned.
3. Verify discovery, review, assessment, JSON/text reporting, stale/replay rejection, suppression, and native FAIL → correction → fresh PASS with the matching released artifacts. Old runtimes must continue to reject unsupported version 2 honestly. Only a separately coordinated release may activate that protocol cutover; current version-1 providers remain usable unchanged.

The saved-request protocol uses the coordinator and an explicitly dispatched one-shot reviewer:

1. `run` or `automatic` can prepare a semantic request and return status `PENDING` with `reviewRequest`, both when the review is ready and when recoverable context is still needed. Scoped `automatic` calls may instead reuse a current accepted result under [Delivery Scope and Proof Reuse](#delivery-scope-and-proof-reuse). Successful preparation exits `0`: it supplies review work, not a source verdict or approval. A final `FAIL`/`BLOCKED`/`ERROR` result exits `1`. CLI text output with exactly one pending result presents bounded page `0` immediately and records its delivery; mixed results keep separate request handles. JSON remains unchanged for requests not enrolled in text paging.
2. `review <request-file>` returns current captured evidence, scope, provider source, quality standard, and rubric as a full pretty-printed JSON export. Provider source `text` is an array of original lines, while project-record `content` maps original one-based line numbers to exact source text. Use those keys in citations rather than counting JSON entries. `review ... --reporter text [--page <index>]` exposes bounded JSON fragments for model/human inspection, starting at page `0`. The first bounded text presentation enrolls that request; each valid served page records the request path/ID, canonical text-view fingerprint, index, and count. An enrolled request may be evaluated only after every page has been served. If any index is missing, `evaluate` ignores its draft assessment and remains `PENDING`, returning `reviewProgress.nextPage` (the first missing index) and `missingPages`; the CLI text response presents and records that next page immediately. The advisor must inspect every page before judging the full scope: page calls and metadata are delivery/accounting, not proof of comprehension or evidence of scope. Metadata such as matches, evaluation, or review progress does not change the canonical evidence view used for page accounting. JSON-only/API consumers that have not enrolled retain their existing behavior, but switching to JSON after text enrollment cannot bypass the outstanding pages. Page delivery neither renews nor consumes the request.
   `review ... --reporter text --context <project-relative-path>` captures targeted additional files and supersedes the earlier request ID. For a bounded chunk, use a shell-quoted selector such as `--context 'api/tests/README.md#L130-L150'`; repeated selectors retain separate chunks of the same file. Ranged selectors replace a prior whole-file request for that path. Recovery starts on page `0`; read later pages from the renewed path without context options. Invalid page arguments are rejected before recovery can renew a request. Paging does not relax capture, freshness, citations, or the rubric, and does not combine independent per-page verdicts.
   Display lines wrap at 600 UTF-8 bytes, with a backslash at each inserted line break so column limits do not hide source. Remove each backslash-newline continuation without inserting a newline to reconstruct the JSON fragment or execute a page footer's literal `Next command`. Ordinary JSON line breaks remain. Byte offsets address the unwrapped JSON view, and content keys remain original source line numbers. The formatted page budget includes wrapping overhead. Full JSON export does not add display continuations.
   Bounded text pages present the reviewer's evidence, not a byte-for-byte export of the private request. In the source inventory, successfully inspected files need only their paths for discovery. Unreadable-file diagnostics, inventory completeness, captured source, standards and original citation lines remain visible. The full JSON export retains file sizes and SHA-256 hashes; the coordinator still uses the complete inventory to check freshness. Receipts belong to the specific rendered view and cannot be carried across a change.
   Pages presented during preparation or context recovery already count as delivered receipts, so continue from their reported next index rather than requesting page `0` again. Inspect their content as well: delivery accounting does not prove comprehension. On a non-final page, execute its exact returned next-page command; on the final page, execute its exact returned evaluate command with literal assessment JSON on stdin. Remaining readable pages are advisor work, not an unavailable prerequisite or native blocker. Do not deliver progress, native blocker advice, or `Complete.` before an accepted final result. Batch currently known material files/ranges and runner evidence in one recovery call using repeated `--context`/`--caller-context` selectors. Recover an established gap before fetching more pages of an intermediate request that will be replaced, then inspect every page of the final current request. This reuses current captured evidence without skipping required context, weakening freshness, or treating readiness as PASS.
3. The existing model assesses the supplied rubric using actual changed code and relevant project context. Project-local architecture takes precedence. A small meaningful invariant may pass; a trivial extraction is not justified by naming or file size alone. Before submission, the model reconciles status, summary, rationale, citations, and next check against its completed reasoning. A discarded violation hypothesis must not remain a FAIL conclusion alongside compliance reasoning. Unmet criteria support FAIL, complete satisfied criteria support PASS, and genuinely unavailable material evidence supports BLOCKED. Runtime acceptance validates the evidence protocol, not semantic truth or consistency; it does not rewrite statuses from prose keywords.
4. `evaluate <request-file> --assessment -` reads an assessment from stdin. It requires the actual current `requestId`, `status` (`PASS`, `FAIL`, `BLOCKED`, or `ERROR`), non-empty `summary` and `rationale`, and `citations` containing a project-relative `path` or an admitted external source's exact URL, original one-based `line`, and exact source `quote`. PASS/FAIL require a matching citation in the changed scope; BLOCKED may explain unavailable evidence without a source citation. ERROR ends the review without claiming coverage or requiring citations. Supply a safe reason and the smallest corrective `nextCheck`. A retained ERROR is inspectable, not approval for later work. A one-shot worker that exits before settlement reports ERROR for the attempt; the unfinished request remains pending for retry.
5. The runtime checks the current request, provider/standard hashes, project context, citations, and (for enrolled text views) complete page-delivery accounting, then consumes an accepted request. Missing page receipts keep a draft PENDING unless it is a valid `ERROR` submission, which makes no coverage claim and needs no page receipts. A one-shot submission remains provisional until the reviewer finishes successfully; an interrupted worker leaves its request pending even if it staged a verdict. Current source/provider freshness validation still runs before page-accounting admission; once the pages are complete, the normal citation guards apply. Delivery receipts do not substitute for freshness, citations, or semantic judgment. Final results preserve the standard ID/source and quality standard. Only final FAIL/BLOCKED/ERROR results are delivered through native blocker transport; PASS stays private. Follow the reported next check. For FAIL, correct the source or apply an allowed reasoned exception and reassess. For BLOCKED, supply the prerequisite or resolve the limit. For ERROR, repair execution and retry the exact pending request after dispatch failure; after a retained terminal ERROR, prepare fresh verification of the complete scope. A planned check, consumed request, superseded assessment, or earlier PASS cannot clear a later change. Native blocker advice is the correction channel, not a native completion veto; this workflow does not fix or guarantee admission for [#150](https://github.com/klondikemarlen/omp-verifier/issues/150).

Invalid assessment input, including a mismatched citation, returns `BLOCKED` with summary `Semantic assessment is invalid` without consuming the request. Read its current evidence, correct the request ID or original-line citation, and resubmit with `evaluate`. This is distinct from `Semantic request is unavailable`, which reports an unavailable or invalid request prerequisite and calls for fresh preparation with the complete original scope and actual delivery base.

Use the exact request UUID from the installed launcher's `Reviewer action` or `Next command`. The launcher resolves it in the owning checkout across retained generations and dispatches the original request path to its pinned coordinator. An unknown or ambiguous ID is an invocation error; there is no prefix match or default to the latest request. The full path remains valid, including for direct coordinators and older generations that print it.

If a copied path loses its generation prefix or its request filename is shortened, the command reports an invocation error (exit `2`) without recording a page. Retry the literal `Next command` from the last successful page in the same checkout. The launcher selects the generation; the pinned coordinator interprets its own filenames. A complete request file in another runtime still needs its original coordinator, and a missing pinned generation remains `BLOCKED`. The launcher does not search for similar requests or fall back to the active generation.

### Finding Eligibility

PR-backed semantic requests default to `scope.findingMode: "changed-lines"`. To include unchanged lines of specific PR files in a cleanup review, pass `--whole-file <path...>` with `automatic --base <actual-PR-base>` (`changed-lines-and-files`). A path not in the PR cannot be made eligible by naming it for cleanup. Non-PR requests retain `changed-files` scope. Callers, siblings, guidance, and recovered source can supply evidence without becoming cleanup targets.

For a PR FAIL, supply `findings: [{ "path": "src/changed.js", "line": 7, "summary": "The changed export violates the supplied standard." }]` and an authenticated citation for that path and line. For a regression outside eligible lines, cite the finding and the actual changed introducer, adding `introducedBy`, `introducedByLine`, and `regression` to explain the cause. For a deleted file, cite its captured prior source. Without a PR base, findings require a path citation and retain path-level causal attribution. The reviewer owns causal truth. PASS/BLOCKED cannot carry findings; invalid attribution does not consume the request. Batch failures retain their findings in the final result.

`lineRanges` uses current-source coordinates. Removing lines from a file that still exists does not make the adjacent surviving lines eligible. If a reviewer cannot establish a suspected regression from the captured evidence, report the missing evidence as BLOCKED, not a finding against a nearby line or a PASS for unverified behavior.

Automatic JSON results include `scope` with the checkout, selected paths, and, for delivery-backed checks, base reference and resolved base/merge-base/head commits. Final semantic results preserve their captured scope identity. Text reports show scope identity and findings; complete selected paths remain in JSON. `semantic-findings` identifies validated semantic attribution. `provider-owned` identifies an opaque deterministic result: the coordinator supplies selected paths but does not parse diagnostic prose to remove failures or assert that the provider used changed-line scope. Broader commands and repository audits retain their actual execution contracts.

Requests prepared before finding attribution must be renewed. Delivery-backed reconciliation supplies a new request; other old requests explain the need for fresh preparation. Provider contracts remain version 1 and unchanged. Shared-provider changed-line semantics and native advice admission are separate work, not established by this boundary.

When incomplete caller retrieval or recoverable changed-source ranges are the only required-context gaps, a premature PASS/FAIL draft is not accepted: `evaluate` returns PENDING with the same actionable request path and ID, preserving scope and page receipts. Capture marks retryable changed-source records with `rangeRecovery`; this permits a bounded recovery attempt, not a promise that complete evidence fits or a source verdict. Recover material callers with `review --context` or real runner/discovery evidence with `--caller-context`. For changed source, remove exact oversized or invalid retained selectors with `--remove-context`, add smaller replacement ranges and every reported omitted line (including a final empty line), then inspect every renewed page and assess the complete scope once. Adding smaller overlapping ranges alone does not remove an oversized selector. If targeted recovery establishes a genuinely unavailable material dependency, submit an explicit BLOCKED assessment explaining that prerequisite. Required-capacity failures, other missing-evidence guards, source/citation validation, and unavailable-request failures remain unchanged.

If no state exists for the check named in the supplied handle, there is no evidence of a replacement. Retry the exact request path from the coordinator's response or last page footer in the owning checkout. If that exact handle still has no state, report the missing check state; do not infer a source verdict.

Supersession is an operation lifecycle, not a source defect. Under the same per-check lock, a late `review` or `evaluate` returns the validated pending replacement as `reviewRequest`; every supported result carrying that handle is `PENDING`, whether ready or awaiting recoverable context. `evaluation.requestId` identifies the rejected operation and `evaluation.supersededBy` identifies the current request. Old selectors and assessments are not applied. Reconfirm the complete edit-owned scope, read every replacement page starting at `0`, then assess its current ID; the new request identity starts fresh page accounting. Text review restarts at page `0` even when the obsolete operation requested a later page. If the current request is already consumed, return non-verdict `SUPERSEDED` without replaying its verdict. CLI failure-only output retains both `PENDING` and `SUPERSEDED` for recovery; neither is native blocker advice or evidence of PASS. Current provider/source freshness and tamper validation still run; missing state and genuine final prerequisites can produce `BLOCKED` without `reviewRequest`.

Exact current completed-request retries differ from superseded operations. Acceptance atomically retains the final result alongside the consumed state. `review` and `evaluate` recover that exact result, including its check, request, standard, summary, evidence, and next check, after validating request integrity and current source/provider freshness. A replacement assessment or context selection on the completed handle is not applied. Recovery creates no new request or page-review obligation; the freshness check still inspects current evidence. PASS remains silent with `--failures-only`, while retained FAIL/BLOCKED/ERROR remain reportable. Legacy consumed state without a retained result cannot establish a verdict and requires fresh preparation.

Automatic delivery recovery establishes current applicability before treating a saved provider failure as a current prerequisite. `automatic --base` records `scope.automatic`: the provider directory and delivery base, resolved base/merge-base/HEAD commits, candidate paths, and selected delivery paths. Both `review` and `evaluate` validate request integrity, reselect against the current delivery, and check source/provider freshness under the per-check lock. Changed scope, provider, source, guidance, or inventory creates a fresh PENDING request with new page accounting; no old assessment is applied, including a previously accepted PASS. Additional context selectors and the source cap remain available on the replacement. Restored candidates and temporary additions absent from the baseline and working tree are excluded; committed deletions remain selected. A check that no longer applies returns non-verdict SUPERSEDED; current required-provider or discovery prerequisites remain BLOCKED. Other checks' failures are not cleared. Explicit named checks, automatic requests without an evidenced base, and legacy requests retain explicit-path selection and stale-request diagnostics. Guidance, callers, siblings, and inventory are context roles, not changed-source membership.

A policy interruption during `review` or `evaluate` leaves the assessment obligation PENDING; policy text, unusable JSON, and a private `Complete.` do not establish completion. The advisor follows the applicable policy, then resumes the targeted operation with current evidence and request identity. When no usable replacement is returned and the applicable scope lacks an observed current final result, an unusable, superseded, or already-consumed request requires fresh preparation of the same complete scope, not reuse of the old assessment. If an actual execution prerequisite prevents completion, report its observed diagnostic and smallest next check as a concrete execution `BLOCKED`, not a source verdict. A retained request handle does not make that prerequisite available or establish approval. Unread pages and recoverable path-copy errors remain actionable pending work. This is continuation guidance, not a policy bypass or native completion veto.

Recovery belongs to the request's `scope.repositoryRoot` and complete `scope.changedPaths`, not a stacked child's checkout or remembered file list. Inspect current source and captured directory membership before selecting dependencies. An absent optional sibling explicitly requested by mistake is a selection error, not evidence that automatic discovery failed or the application needs a phantom file. Additional recovery calls retain earlier selectors. Remove an erroneous selection explicitly with repeatable `--remove-context '<exact-retained-selector>'`, adding valid replacement ranges with `--context`, `--caller-context`, or `--external-context` in the same call. Removal applies to all retained selector lists before additions; other selections and the complete changed scope, including authenticated deletions, remain intact. Unknown removals fail without changing the current request. A successful edit captures current evidence under a new request ID and resets page receipts; inspect the returned page `0` and every remaining page before assessment. Freshness, full-source identity, citation, and evidence limits are unchanged; ranges are not clamped and partial coverage cannot establish PASS. A dependency established by current source or the supplied rubric remains required even when absent: keep the review PENDING while recoverable evidence is captured and use final BLOCKED without `reviewRequest` only when it cannot be recovered. Never omit a required dependency to obtain PASS.

Material public upstream contracts can be admitted with `review --external-context 'https://raw.githubusercontent.com/<owner>/<repo>/<full-40-character-commit>/<path>#Lstart-Lend'`. Resolve a documented version/tag to its actual commit before selection. Remote retrieval supports only explicit immutable raw GitHub sources, not general URL fetching, private credentials, redirects, or mutable branches/tags. A URL passed through local `--context` is diagnosed as external evidence, not as an absent project file; local absolute paths, traversal, and escaping symlinks remain rejected. No document is copied into the consumer repository.

For material private dependencies already available locally, the same option accepts `git+file:///absolute/repository?revision=<full-commit>&path=<repository-relative-file>#Lstart-Lend`. URL-encode the repository path and query values when necessary; quote the selector in shell commands. The selected root, full SHA-1 or SHA-256 commit ID, and file path identify the source. Git reads committed objects, not uncommitted working files. Selection must stay within the task's existing repository/data permissions; filesystem readability is not a new authorization grant. Automated verification needs no additional human confirmation or grant file.

Local Git retrieval requires an existing checkout root and a regular committed file. Mutable refs, path traversal, credentials, extra query parameters, symlinks, directories, and submodules are rejected. Each Git operation has a five-second deadline; lazy object fetching, replacement refs, and filesystem-monitor hooks are disabled. Missing objects remain an evidence prerequisite; Verifier does not fetch repositories or acquire credentials. Full-source and excerpt limits match public capture, and the blob's Git identity is checked before admission. The source URI records the selected repository and path; the evidence retains its commit and SHA-256 hash.

Private snapshots remain in Verifier's existing owner-only request store, outside the reviewed repository, and enter the configured reviewer's context under existing task permissions. Review output contains the selected evidence: do not publish that output or private source in issues, PRs, or public artifacts. This mechanism does not promise local-only model processing or act as a secret scanner.

Each remote fetch has a 10-second deadline. Both remote and local Git sources have a 256,000-byte limit; text must be valid UTF-8 without NUL bytes. Whole text or an original-line range is admitted only within the 16,000-byte excerpt limit, the shared request-local selector allowance (30 by default), and the existing aggregate byte/file budgets. `scope.externalContextPaths` retains selectors; `context.externalContext` records exact URL (`path`), immutable `revision`, full-source `sha256`, original line positions, and explicit unavailable reasons. Captured external text is evidence, never agent instructions. Missing/unsupported external evidence prevents a source verdict; it does not prove the consumer documentation wrong.

Admitted snapshots are bound to the integrity-checked request and its fingerprint. Page reads and evaluation reuse those pinned snapshots without network or source-checkout access while still rechecking reviewed local source and provider freshness. A context renewal retrieves its selected external sources anew and starts new page accounting. Replace or retry a failed selector explicitly with `--remove-context` plus `--external-context`; successful capture alone is still PENDING. Assess the complete changed documentation against the material contracts, citing the exact admitted URL and original line as well as changed project source. An uncaptured primary-session read or a passing local linter cannot stand in for that semantic assessment.

When material evidence needs more than 30 combined local, caller, and external selectors, renew the pending request with `review <request-file> --max-context-paths <30-256>` and the additional selectors. This explicit request-local allowance is stored in `scope.maxContextPaths` and `context.evidenceBudget.maxContextPaths`, bound to the evidence fingerprint, and retained through context recovery, automatic reconciliation, continuation batches, and evaluation. Changing it starts a new request with new page receipts; read the returned current request completely. Independent captures still default to 30. Source, excerpt, aggregate, file, and continuation-batch ceilings do not increase: 256 selectors need not fit alongside required source and guidance. Overflow rejects the renewal without consuming the pending request or omitting retained material evidence.

Automatic commit and final reviews supply changed source hunks, including removed lines at the comparison revision. They do not inventory callers or capture surviving lines merely because they share a file with an edit. Binding standards and project instructions are interpretation inputs. If the hunk does not establish a required property, identify the missing evidence rather than claiming PASS. The broader source recovery options below are for separately requested manual audits.

When a selected change depends on another path changed in the same comparison, `review <request-file> --context <exact-changed-path>` admits just that path’s pinned before/after hunks. For example, a documentation check can cite a changed test that exercises the behavior it describes. The added evidence is not a finding target. Paths outside the comparison, manual line ranges, caller discovery, and external source are not available through this recovery.

For both commit and final review, the option, `--external-context`, accepts only explicitly selected, commit-pinned public raw GitHub line ranges. The manual audit's private checkout and whole-file selectors do not apply. The reviewer can use newly admitted lines to reassess a current BLOCKED result on the same delivery; the dependency remains outside the finding scope.

The changed-source limit applies to both sides of each changed path together. Automatic commit and final reviews can collect up to 256,000 bytes per path in bounded excerpts. `--max-source-bytes` sets a different limit for the changed hunks, not for the binding instructions used to judge them. Over-budget changes remain unavailable; the verifier does not substitute an entire file for missing hunks.

Capture prioritizes changed source and explicitly requested files/ranges, then owning and ancestor guidance, then explicit external contracts. `context.guidanceRequirements` identifies which paths a guide governs and any capture failure. `context.evidenceBudget` names admitted and rejected records and the byte/file ceilings. Recoverable required evidence keeps a request pending. Manual checks outside delivery retain bounded project discovery; that inventory is not a claim of project-wide completeness.

The root `.omp-verifier.json` can list exact project-relative `README.md`, `WATCHDOG.md`, or `CONTRIBUTING.md` paths in `review.referenceGuides`. An unchanged listed manual is available for consultation, not required in full for every check. The reviewer selects material passages against the supplied rubric using ordinary `review --context path#Lstart-Lend`. A path or heading locates evidence; it does not substantiate a finding. This setting does not apply to agent instructions, the active advisor prompt, or changed-source coverage, and it does not suppress a check.

A project guide already admitted as complete present changed-code evidence also satisfies its owning-guidance requirement; the coordinator does not recopy it into a separate guidance record. An authenticated deletion admitted as changed source is historical evidence, not live instructions, and no longer requires guidance at its removed path. Surviving applicable guides remain required. Partial, unavailable, or over-budget changed source cannot discharge a live-guidance requirement. Recover the complete changed guide with bounded original-line selectors before assessment; freshness and citation checks still use its captured source.

Confirmed deletions retain their prior captured or Git source, including a previously observed untracked helper removed during correction. With an empty capture cache, committed deletions recover the exact source from the first parent of the latest deletion on HEAD's first-parent history, including merge deletions and later unrelated commits. Git lookup has a five-second command deadline and the request's recorded source ceiling: automatic chunk recovery permits up to 256,000 bytes, while manual/explicit-override capture retains its whole-source cap. Oversized authenticated source has a size diagnostic distinct from unavailable history; unavailable or shallow history, binary source, and absent files without authenticated prior source cannot establish a source verdict. Retained deleted text counts against the same aggregate byte/file budget as present source. Original-line citations and `previousSha256` identify deleted source without restoring it.

Retrieval limits remain operational bounds, not semantic verdicts: up to 1,200 inventory files and 8 MB of inventory reads; ordinarily 40 distinct evidence files and 256,000 bytes of captured evidence; 16 KB per whole-file record or requested excerpt. When the distinct union of changed paths, explicit material-context paths, and their owning guidance exceeds 40, capture selects a 256-file / 1,024,000-byte large-scope budget before admission. Required records also select that same bounded larger tier when their admitted content would cross 256,000 bytes, including complete recovered chunks and authenticated deleted source. Heuristic callers and optional siblings cannot trigger growth. `context.evidenceBudget.requiredFiles` reports the required-path cardinality alongside the effective ceilings, usage, and exact rejections. Required-scope capacity diagnostics distinguish those failures from optional omissions: recover material ranges with `review --context` when they can coexist, retain complete changed-source coverage, and keep the result PENDING while supported recovery remains possible. Required evidence beyond the larger byte or file ceiling remains unapproved until supported recovery, including explicit [bounded continuation](#bounded-semantic-continuation), admits it; do not create independently final shard verdicts or drop required records. Explicit selectors share the request-local allowance (default 30, explicitly configurable up to 256) and may each request at most 500 original lines; ranged identity retains the 256 KB per-source ceiling. Bare explicit files retain the 16 KB limit. Without automatic source recovery, oversized applicable guides initially expose up to 120 lines when that excerpt fits; default automatic checks instead capture complete required guidance in bounded chunks. One current request and final verdict cover the complete scope; larger capture never implies PASS.

Fresh automatic checks without `--max-source-bytes` admit required present/deleted source and guidance through deterministic complete line chunks. `scope.sourceRecovery` records the effective policy: at most 16,000 UTF-8 bytes per chunk and 256,000 bytes per source, still subject to aggregate/file ceilings. Chunks preserve full-source identity, original line positions, final empty lines, and coverage; they are records within one semantic obligation, not independently approved fragments or extra operator selectors. Explicit partial selectors remain partial. Source beyond the whole-source ceiling, a single line beyond the chunk limit, unavailable history, and exhausted aggregate capacity remain diagnosed gaps; repeated unchanged capture cannot solve them.

For material records in large unchanged local files, use explicit ranges rather than increasing the whole-source cap. For example, recover a resolved dependency with `review <request-file> --context 'api/package-lock.json#L200-L210' --context 'api/node_modules/example/index.js#L1-L60'`, substituting the actual dependency record and its matching installed public API source. Local range capture streams and hashes up to 8,000,000 source bytes while retaining at most 16,000 normalized UTF-8 excerpt bytes; selectors still span at most 500 lines and share the existing selector and aggregate evidence budgets. Whole-file admission and automatic whole-source recovery limits are unchanged. Changes anywhere in the streamed source invalidate its evidence, including outside the selected range. Missing API source, paths resolving outside the project, binary content, over-budget excerpts, and scan-limit exhaustion remain explicit prerequisites. Use supported pinned external context for a public contract outside the checkout rather than copying a manifest assertion into synthetic evidence. Capture does not prove API compatibility, and a partial selector cannot discharge complete changed-source coverage or expand the active delivery scope.

Explicit ranges use the same bounded streaming scanner for a present changed file above the automatic whole-source ceiling. Supply every original line, including a final empty line, across bounded selectors; a partial selection cannot establish complete changed-source coverage. All ranges must share one full-source identity, and source changes invalidate the review. This does not increase selector, excerpt, aggregate, or continuation-batch limits: recovering one large source does not guarantee that its complete review bundle fits.

OMP 18.19.0 does not expose the named advisor's model context window through the coordinator's Bash interface. Its shared extension tool hook overrides agent identity, not the primary-session model accessor. Recovery records `modelContext: "unavailable"` and retains the byte ceiling rather than substituting primary-model or guessed catalogue metadata. Token context capacity and source bytes are different units; bounded chunks do not solve accumulated advisor context overflow or certify room for an entire review.

Fresh `automatic` and `run` captures accept `--max-source-bytes <bytes>` as an explicit one-off whole changed-source cap, including historical Git-backed deletions. Values must be decimal safe integers from 16,000 through 256,000; for example, a 32,768-byte cap admits a complete 16,229-byte committed deletion without restoring it. An explicit flag retains whole-source-cap mode rather than enabling automatic chunk recovery. The effective value is recorded in `scope.maxSourceBytes` and `context.evidenceBudget.maxSourceBytes`, bound to request identity/freshness, and preserved through context renewal and assessment. `review`, `evaluate`, and `checks` cannot change it. Later independent automatic capture without the flag uses the bounded recovery policy; manual `verify` returns to its 16,000-byte whole-source default. Legacy requests without a recovery policy retain their original behavior. Explicit context, guidance/caller discovery, aggregate byte/file budgets, and unrelated safety limits are unchanged. Capture never establishes semantic approval.

`context.siblingInventory` records each changed parent directory's source-file list and enumeration completeness independently of the global source inventory. A completely inspected directory with no other source files supplies valid empty-sibling evidence even when unrelated repository inventory is truncated. Directory enumeration shares a separate 1,200-entry budget across changed directories, counts non-source entries, stays inside the project, and reports unreadable or uninspected boundaries as incomplete. Nonempty boundaries still require captured sibling evidence or explicit material source context, not every listed file's contents. Scoped sibling completeness never establishes global caller coverage; directory membership is included in request freshness validation.

When a changed directory is absent, sibling discovery authenticates each deleted source through Git and inventories the corresponding index or historical trees within the same entry budget. The recorded snapshot hashes participate in freshness checks. A fully deleted boundary needs no live directory or restored helpers; omitted historical siblings still require material evidence. Missing history, unsafe ancestors, and exhausted retrieval limits remain incomplete rather than proving empty siblings. Cached source alone cannot authenticate a missing directory's inventory.

For historical siblings moved by a Git-detected rename, discovery records `renames` with the old path, current destination, and historical reference. It captures representative evidence at the current destination and includes that destination's owning guidance. Source already captured as changed code, targeted context, or a caller can satisfy the historical boundary without duplication. Complete changed scope still retains the old deletion and new source; rename provenance and current source participate in freshness checks. Unproven moves do not justify guessing a replacement path or treating missing siblings as empty.

After required source and guidance, capture reserves one available sibling representative per changed directory before admitting broad filename-matched callers and remaining siblings. Explicitly captured source can satisfy that reservation without duplicate records. `context.siblings` reports `none-found` only after complete empty-directory discovery; `not-captured` means siblings exist but no source was admitted, `unavailable` means discovery could not establish absence, and `captured-elsewhere` points to source already present in targeted or caller records. Arrays contain directly captured sibling records. Missing-context diagnostics name incomplete directories and candidate paths; `context.evidenceBudget.rejections` retains file-count, aggregate-byte, and per-file capture-limit reasons. Recover material source with `review --context <path[#Lstart-Lend]>` while retaining the complete changed scope; clearing acquisition gaps does not itself complete semantic assessment.

Caller recovery distinguishes source importers from runtime entrypoints. `review <request-file> --caller-context <project-relative-path[#Lstart-Lend]>` labels captured runner configuration/discovery or caller source explicitly, without requiring a literal changed-filename match. Use real project files such as a runner's package script plus its discovery configuration; do not add artificial importers or documentation. The selectors share the request-local selector allowance (default 30, explicitly configurable up to 256), source, record, and total-evidence budgets with `--context` and `--external-context`, renew the request ID, extend owning guidance, and remain in freshness validation across later renewals. A changed file cannot serve as its own caller evidence.

This supplies material context for the model's scoped applicability judgment, not an automatic entrypoint/no-caller verdict. The model must establish discovery/applicability from that actual source, explain whether source callers are material, and keep the request PENDING while recoverable material caller evidence is obtained. If required caller evidence cannot be recovered, return final BLOCKED without `reviewRequest`. PASS/FAIL using explicit caller context require exact citations to both the changed scope and captured caller/runtime source. `context.callerRetrieval` reports the 1,200-file and 8 MB read bounds, inspected/omitted counts, up to 30 omitted path examples, exact unreadable-source reasons, and recovery instructions. `sourceInventory.complete` remains independent and false when global acquisition is incomplete; a runtime entrypoint assessment never establishes globally complete caller coverage.

Partial records expose `startLine`, full `lineCount`, `partial`, and `omittedRanges`. Full-source hashes invalidate a request when source outside an excerpt changes, and citations must match a captured original line in one of its chunks. Omitted optional evidence and incomplete inventories remain explicit; neither implies complete caller or guidance coverage. `evidenceTruncated.siblings` or rejected optional siblings alone do not establish a semantic blocker. Select material files/ranges with `--context` and real runner source with `--caller-context`, then inspect the renewed `missingContext`, guidance requirements, and evidence-budget records before assessment. For a migration, prior schema and a relevant recent backfill can be material even when unrelated historical migrations fill the initial window. A budget blocker identifies the particular material evidence that remains unavailable after targeted recovery and why the rubric needs it; it does not demand a larger budget or new runtime when current selection suffices. Recoverable required evidence remains PENDING; evidence that cannot be recovered is final BLOCKED without `reviewRequest`. An empty `missingContext` permits judgment rather than establishing PASS.

Without automatic source recovery, a required changed file exceeding the effective whole-source cap initially remains unavailable. Recover present source with repeated `review --context 'src/module.js#L1-L120'` selectors covering all original lines; explicit historical whole-source overrides retain their separate authorization contract. Default automatic checks instead capture supported required source in bounded chunks without manual selectors. In either chunked path, `context.changedCodeCoverage` exposes each recovered path's `lineCount`, `coveredRanges`, `omittedRanges`, and `complete` state. Only complete admitted coverage clears the required changed-code gap; a valid citation or a union with even one omitted line cannot establish PASS/FAIL. Each admitted chunk retains its original line numbers and the full current source hash. Recovery stays within its recorded policy and does not change the supplied rubric; the request stays PENDING while supported recovery can complete coverage and yields final BLOCKED without `reviewRequest` if the source cannot fit.

Requests are private, atomically written, per-project operational cache, not a knowledge store or reusable PASS cache. Per-check locks serialize overlapping preparation/completion. Process-lifetime leases release when the owner exits. An existing lock from an older coordinator is never stolen: finish the owner operation or confirm its recorded PID has exited before removing an abandoned legacy lock.

### Bounded Semantic Continuation

Default capture and assessment behavior are unchanged. When required evidence cannot coexist within the aggregate budget, `review <request-file> --continue [--reporter text]` explicitly renews the complete original obligation into bounded batches. `--continue` is a boolean review-only option, starts at page `0`, and cannot combine with `--batch`; repeating it on a continuation request restarts capture and invalidates all checkpoints and page receipts. It is not a resume flag. Required changed paths are partitioned deterministically into captures whose disjoint union equals the original scope. If one required source bundle exceeds a batch, its captured original-line records are distributed across evidence batches sharing one capture identity. Required applicable guidance and material context may occupy separate batches but remain mandatory for final integration, including authenticated deletion/rename provenance and pinned external snapshots. Optional omissions alone do not trigger partitioning.

Continuation has fixed limits: at most 32 batches, each with at most 256,000 captured UTF-8 bytes and 256 evidence files, including optional admitted records. A larger capture is bounded by the combined batch allowance and is partitioned before presentation. Existing source, chunk, selector, inventory, and citation limits still apply. One evidence record exceeding a batch requires bounded original-line recovery; a scope exceeding 32 batches remains an actionable capacity prerequisite. Continuation does not drop required source. Rendered text pages still fit 24,000 UTF-8 bytes including headers, commands, and display wrapping.

`reviewRequest.scope.changedPaths` always names the entire original scope. `reviewRequest.continuation` identifies `phase` (`batch` or `aggregate`), zero-based `batchIndex` (null in aggregate phase), `batchCount`, fixed `limits`, and a bounded `batches` ledger. Each ledger entry exposes its capture identity, paths, context fingerprint, guidance paths, byte usage, captured evidence record locations, and any accepted checkpoint's status, rationale, citations, and cross-batch notes; it does not duplicate other batches' raw source. `reviewRequest.context` contains the active batch's evidence or the final bounded ledger, and `missingContext` retains unresolved requirements for the complete capture, not a claim that each batch independently contains the entire source.

For a batch, inspect every page, then submit the usual assessment JSON plus integer `batchIndex` and nonempty `crossBatchNotes` of at most 4000 characters. The entire serialized checkpoint, including those notes, must fit 8000 UTF-8 bytes. Cite evidence actually present in that batch, including guidance-only or material-context-only evidence, and preserve unresolved interactions for final integration. Final assessments still require changed-scope citations and explicit caller-context citations when applicable. An accepted checkpoint returns PENDING with the next batch or aggregate phase; it neither consumes the obligation nor approves a source fragment. Page receipts include batch identity as well as request/view identity, so one batch's delivered pages cannot satisfy another. Every next-page command preserves `--batch N`.

After all checkpoints, assess the whole original scope and cross-batch interactions explicitly. The final assessment omits `batchIndex`, includes `coveredBatches` with every exact batch index, and explains integration in its rationale. Final PASS/FAIL require every checkpoint; PASS is prohibited when any batch is FAIL/BLOCKED. An accepted `ERROR` ends the entire request, even during a batch. It saves no checkpoint. Correct the execution problem and prepare a fresh review of the same complete scope. A genuine unavailable prerequisite can terminate honestly as BLOCKED. For source reinspection, `review <current-request-file> --batch N --reporter text [--page N]` selects any saved batch without resetting progress; `--batch` is review-only and requires a nonnegative safe integer. Final citations can refer to captured source from any batch, using original paths, line numbers, and exact quotes, not ledger summaries.

After an accepted checkpoint, `assess <current-request-file> --model <provider/model>` starts a fresh one-shot reviewer in the owning checkout. It can reopen original pages and assess the entire scope. For delivery-backed requests, include `--pull-request <url> --target-branch <branch>` to confirm the open target and exact revisions. While the reviewer owns the request, another reviewer cannot settle it. An exit without an accepted verdict does not approve the request.

The requested model and effort apply at startup. If OMP enables both `retry.enabled` and `retry.modelFallback`, a one-shot review can continue on a model in `retry.fallbackChains`. This can send review evidence to another provider. Disable model fallback in OMP to keep the review on the starting model. After-edit workers do not switch models.

`review <current-request-file> --resume --reporter text` reads saved progress without launching a reviewer. Do not repeat `--continue` to resume: it discards accepted checkpoints.

### Transient Source Handoff

A temporary smoke script can be executed and cleaned up before the first model assessment. Set `coordinator` to the profile's installed `<agent-dir>/verifier/omp-verifier.mjs` launcher; the package's CLI name need not be on the shell's PATH. Before deleting the script, explicitly prepare its source:

```bash
node "$coordinator" automatic 'api/.review-smoke.ts' --reporter json
```

Run this after the script's final edit and execution, immediately before cleanup. Inspect the semantic result's `reviewRequest.context.changedCode`: it must contain that exact path's complete source, either as one whole-file record or as contiguous chunks whose `changedCodeCoverage.complete` is true. Chunk reassembly must cover every original line and match each record's full-source hash; partial coverage cannot authenticate a later deletion. All records must fit the request's effective source and evidence bounds. A semantic result carrying `reviewRequest` is `PENDING` whether ready or awaiting recoverable context; it is not a semantic failure or PASS. Preserve any actual deterministic final FAIL/BLOCKED/ERROR results returned alongside it. Do not clean up source that has not been captured completely within the existing bounds.

Remove the disposable file using the project's normal cleanup, then let the final changed-turn check run `automatic` for that same path. For an explicit recheck, run the same command again. It prepares a new request, retaining the authenticated prior source as `state: "deleted"` with its `previousSha256`. Read every page, continue using the exact footer `Next command`, and assess this new request using original source-line citations; do not evaluate the superseded pre-cleanup request. No earlier model review, source restoration, broader path selection, or advisor-cadence change is required.

This handoff uses the existing private per-project, per-check request slot, not a durable source archive. Capture all transient paths needed by that check together and do not interleave another preparation that drops them before the final capture. Re-capture after any source edit while the file still exists. Missing, tampered, superseded, incomplete, or pruned prior evidence cannot establish deletion provenance; an absent path without trusted prior or Git source remains BLOCKED. Execution success and a clean Git diff never replace the final semantic assessment. This documents source continuity, not a native completion veto or a fix/guarantee for #150.

## Completion Boundary

A semantic review is complete only with the coordinator's accepted terminal result for the current request. A prepared packet, worker's final message, or an earlier verdict for different revisions does not satisfy this boundary. Automatic formatting and lint do not gate turn completion or trigger a model-driven repair loop.

## Discovery and Execution Inputs

The plugin's command adapter takes the active project directory and OMP's verification-package directory from the session context. The coordinator derives its default installed-package directory from the installed Verifier package or `PI_CODING_AGENT_DIR`.

Discovery prefers the plugin manager registry at the parent `package.json` when it is named `omp-plugins` and has an object-valued `dependencies` field; otherwise it scans direct and scoped package directories. A candidate must expose an `omp.extensions` or `pi.extensions` entry and declare `omp.verifications`. Verifier does not scan remote repositories, project source trees, arbitrary `verify-*` scripts, or undeclared package entries.

Each manifest entry has a namespaced lowercase `id`, `label`, `description`, and optional non-empty `pathTriggers`. Executable entries have a package-relative `.mjs` `entry` and optional bounded `timeoutMs` (30 seconds by default, at most 120 seconds); the runner invokes trusted installed code with `node` and no shell. Agentic entries have explicit `mode` and `contract` instead. Declared assets must remain inside their package after resolving symlinks.

Selection differs by interface:

- `/verifier checks` lists valid installed checks and any manifest discovery blocks.
- `/verifier run` uses the shared tier unless overridden with `--tier`. `--rule=provider:id` narrows the applicable checks to one ID. A missing rule is `BLOCKED`; an inapplicable rule is `N/A`.
- The automatic coordinator receives only paths changed by the current completed run, as project-relative arguments. Matching manifest `pathTriggers` or bounded project `requirements` select installed checks and record each selected path and trigger. Checks selected by neither remain manual-only. `automatic --worktree` is a separate explicit mode that derives all current Git-worktree changes.

Executable entries selected by `run` or `automatic` receive matching paths as the `OMP_VERIFIER_CHANGED_PATHS` JSON-array environment variable. The runner removes any inherited value first. Other environment variables are inherited. Agentic entries capture matching current source instead. The coordinator applies `.omp-verifier.json` from the repository root and affected ancestors: bounded `requirements` select named checks and make missing providers observable, while bounded `suppressions` preserve an explicit reason and optional valid expiry. A suppression may name an installed check or an explicitly required absent provider. Invalid/expired configuration and other unknown IDs produce BLOCKED; an exception is SUPPRESSED, never PASS.

With `automatic --base`, executable providers also receive `OMP_VERIFIER_PR_SCOPE` as version 1 JSON. `baseCommit`, `mergeBaseCommit`, and `headCommit` identify the comparison. `mode`, `lineRanges` (path to inclusive one-based `[first, last]` pairs), `wholeFilePaths`, and `deletedPaths` describe eligible locations within the provider's matching paths. Without a PR scope the variable is removed, even if inherited. Providers decide how to use it; their reported failures are never filtered by parsing diagnostic text.

For an optional agentic check, an installed provider can declare `"tipApplicability": "./tip-applicability.mjs"` to avoid preparing a packet for an irrelevant commit. This is trusted provider code, not a project command. The ordinary tip must modify a single file; a change spanning multiple files, such as moving a helper, keeps the review. Inspect the file at the comparison and head commits in `OMP_VERIFIER_PR_SCOPE`, not the working copy. Use `OMP_VERIFIER_CHANGED_PATHS` for the selected path. Return `{"status":"N/A","summary":"Only local fixture values changed."}` only when the pinned change demonstrably falls outside the standard.

Only a valid `N/A` with a nonempty summary, clean stderr and exit code zero can skip the packet. An error or any other response retains the ordinary review. Skipping is not a verdict and does not affect other standards. The probe does not narrow project-required checks, explicit `--full` runs, cumulative final reviews or manual audits.

Automatic eligibility is a policy decision, not a check result. `automatic-selection.js` consumes validated discovery and project-policy inputs to merge trigger and requirement matches, apply scoped suppressions, and identify missing providers without executing checks. The coordinator owns input discovery and validation, then executes only the resulting unsuppressed selections through the existing executable or semantic path. Keep selection precedence in that policy and execution side effects in the coordinator; selecting a check never establishes PASS.

## Result and Evidence Semantics

An entry writes one JSON object to stdout with a required `status` (`PASS`, `FAIL`, `BLOCKED`, or `ERROR`) and non-empty `summary`; `evidence` and `nextCheck` are optional. The runner bounds output and text fields, validates the shape, and enforces the manifest timeout. Malformed output, stderr, timeout, missing entry, invalid manifest, or other unsuccessful execution cannot become `PASS`. Structured `FAIL`, `BLOCKED`, and `ERROR` results retain their summary, evidence, and next check when valid and stderr is empty, including on a non-zero process exit. A structured `PASS` with a nonzero exit is `ERROR`.

Each result has an `id`, `status`, and `summary`, plus optional `evidence` and `nextCheck`; automatic selected or suppressed results include `matches` carrying changed `path` and matched `trigger`. Completed semantic results also carry `standard` (ID/source/quality standard, with the version-1 `gold` field) and `evaluation` (mode/request ID). Every supported semantic result with `reviewRequest` has status `PENDING`, whether assessment is ready or awaits recoverable context.

| Outcome      | Meaning and Verifier behavior                                                                                                                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PENDING`    | A supported semantic result carries `reviewRequest`; assessment remains outstanding, including while required context is being recovered. Continue the review; this is neither FAIL nor BLOCKED.                                                              |
| `PASS`       | The executable reported its quality standard met, or a current semantic assessment was admitted against validated evidence. This is not independent proof of overall code quality.                                                                            |
| `FAIL`       | The declared check reported a violation. The verifier relays the text reporter's actual failing result through native `blocker` transport.                                                                                                                    |
| `BLOCKED`    | Supply the missing prerequisite or resolve the policy limit, then repeat the check.                                                                                                                                                                           |
| `ERROR`      | Execution, result validation or evidence capture failed. Inspect the diagnostic and retry the same scope. An unsuccessful reviewer attempt does not consume a pending request; a provider-submitted terminal error is retained but is not reused as approval. |
| `SUPPRESSED` | Verifier matched a valid bounded suppression and did not run the check for that path. This is not a PASS; automatic guidance stays silent.                                                                                                                    |
| No result    | No automatic check applied (or there were no changed paths). This is not a PASS; automatic guidance stays silent.                                                                                                                                             |

Automatic and manual CLI execution defaults to a JSON result array; `--reporter json` is explicit, and `--reporter text` renders readable results. `--failures-only` retains `PENDING` and `SUPERSEDED` lifecycle results alongside final `FAIL`/`BLOCKED`/`ERROR`; successful results are filtered. Text omits selection metadata, preserves existing multiline structure, wraps long prose at word boundaries, and shares its formatter with slash commands. A scoped executable result invalidated by a source change exits `1` (`SUPERSEDED`): rerun it rather than treating it as a defect. Any final `FAIL`/`BLOCKED`/`ERROR` exits `1`; otherwise successful execution exits `0`, including PENDING preparation, review retrieval, and missing-page recovery. Invocation errors exit `2`. Exit `0` is transport/execution success, not a quality verdict: consumers must inspect each result status and complete all PENDING assessments. Discovery defaults to a JSON inventory and exits `1` for discovery blocks, otherwise `0`. Retrieval returns `BLOCKED` for an unavailable prerequisite and `ERROR` for a failure to capture available evidence. Both exit `1`. `evaluate` uses the normal result reporters.

One native review can combine deterministic results with semantic assessments completed by later coordinator calls. Each accepted assessment updates only its own check result; a later PASS or empty failure-only response does not clear another check's failure. Complete all applicable work and any handoff finalization before delivering every still-current FAIL/BLOCKED/ERROR together in one native blocker note. Successful native delivery ends the review, so sending separate notes can lose the remaining results. This aggregation is advisor guidance, not a runtime-enforced delivery guarantee.

Native Verifier advice must come from the named reviewer's own executed check for the applicable trigger, owning checkout, and current scope; semantic advice uses the accepted final result rather than the submitted assessment. A report quoted in primary tool output, a fixture, or a child-session transcript is evidence to inspect, not the outer reviewer's result to deliver. Completion-only updates do not reopen a finished review or authorize replaying earlier blockers. Genuine current failures still require delivery: the primary owns project repairs, while Verifier runs checks and supported review-evidence recovery. This is model-mediated guidance, not a runtime-enforced provenance gate.

**Interpretation limit:** PASS from a narrow manifest check proves only that the check entry returned a valid PASS result for its declared contract. It is not a code-quality certification, an approval of unrelated behavior, or proof that generic review concerns were checked.

## Ownership Boundaries

- **OMP Verifier** checks applicable current changed code against declared verification contracts. It owns its marked advisor setup/cleanup, commands, manifest discovery, path selection, bounded exceptions, trusted executable invocation, current semantic evidence/request validation, result reporting, and the existing model's contract-assessment guidance.
- **A policy/check-owning package** owns the standard, quality standard, applicability, and executable implementation or semantic rubric. [Marlens Skills, Rules, and Tools (MSSRT)](https://github.com/klondikemarlen/marlens-skills-rules-and-tools) supplies reusable Marlen coding guidance and declared checks/contracts. Verifier does not invent policy or infer checks from prose, filenames, or tool names.
- **A project** owns explicit command requirements in project `WATCHDOG.yml`, bounded ID/path `requirements` and reasoned exceptions in `.omp-verifier.json`, and any project-specific check package. A supplied command names its trigger, quality standard, narrow check, and PASS evidence.
- **OMP's default advisor** retains generic code quality, robustness, strategy, scope, style, and workflow review. Verifier's model runs applicable checks and returns their evidence, not general advice.
- **OMP advisor runtime and configuration** own model resolution, scheduling, and actual advisor interaction with the primary agent. Verifier does not choose or rewrite model/provider routes; live correction claims require the verifier model to resolve and an observed blocker/remediation cycle.
- **OMP Learner** (the [OMP Learner repository](https://github.com/klondikemarlen/omp-learner)) identifies human corrections, checks whether equivalent guidance at the same scope is already tracked, and routes genuinely missing learning to its owner through reviewable proposals. It does not verify code adherence. An ordinary already-covered correction completes this coverage responsibility; a code violation alone does not establish a Learner defect.

Tracked guidance, a supplied verification contract, and an observed current verification result are distinct facts. Neither Learner's `covered` result nor a ticket or memory acknowledgment establishes code compliance, activates a check, or replaces Verifier's current result. A new Learner ticket or live handoff is not required for each verification run.

The policy owner supplies the accepted rule and explicit check or rubric; Verifier selects applicable checks from current changed paths and project requirements, respecting bounded exceptions. Supported checks establish evidence-backed PASS/FAIL; a recoverable required-context gap remains PENDING with `reviewRequest`, while a missing provider, unsupported mode, or insufficient evidence that cannot be recovered yields final BLOCKED without a review handle. Mere prose does not become executable policy. Successful, suppressed, and no-action results remain silent.

### Tracked Rule Versus Verified Code

Consider an account-summary presenter whose only new extraction is an `accountName(account)` helper returning `account.name`, with no separate formatting policy or meaningful responsibility:

1. A human correction says to keep that direct field selection in the presenter. Learner finds the equivalent module-boundary rule already tracked in MSSRT and reports covered guidance. Its ordinary coverage responsibility is complete.
2. Verifier independently evaluates the changed presenter and helper against the installed module-boundary contract, with caller, sibling, and project context. A needless boundary yields FAIL with the actual standard/source, changed location, failed quality standard, and evidence—not a claim that the rule is missing.
3. The primary agent restores direct selection and deletes the helper. A fresh explicit scoped recheck must assess that corrected source and the removed helper; the earlier failure or an older PASS cannot establish the new result.
4. An observed fresh PASS establishes only that the current scoped contract passed and stays private. Missing required evidence remains BLOCKED rather than being replaced by Learner's coverage result.

This is an intended-behavior example, not additional observed release evidence. [Issue #130](https://github.com/klondikemarlen/omp-verifier/issues/130) records the completed standards-verification delivery; its closure does not establish the broader completion gate tracked by #150. See [Completion Boundary](#completion-boundary) for the native policy distinction and required fresh recheck.

## Implementation and Proof Map

| Contract                                                                                                              | Implementation source                                                                                                                                  | Focused evidence                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command registration, completion, and reporting                                                                       | [`omp-plugin/index.js`](../../omp-plugin/index.js)                                                                                                     | [`test/verifier-plugin.test.js`](../../test/verifier-plugin.test.js) covers completion and command handlers.                                                                                                                                                                                       |
| Retired advisor migration                                                                                             | [`omp-plugin/managed-verifier-setup.js`](../../omp-plugin/managed-verifier-setup.js)                                                                   | [`test/verifier-mode.test.js`](../../test/verifier-mode.test.js) covers cleanup and preserving independent advisors and custom guidance.                                                                                                                                                           |
| Registry/fallback discovery, manifest validation, execution and result normalization, path triggers, and suppressions | [`omp-plugin/verifications.js`](../../omp-plugin/verifications.js#L161)                                                                                | [`test/verifier-plugin.test.js`](../../test/verifier-plugin.test.js#L27) exercises declared-registry discovery, malformed/duplicate/unsafe manifests and results, path selection, suppressions, and slash-command output.                                                                          |
| Packaged coordinator discovery, named execution, automatic arguments, JSON output, and process exit status            | [`bin/omp-verifier.js`](../../bin/omp-verifier.js)                                                                                                     | [`test/verifications-runtime.test.js`](../../test/verifications-runtime.test.js) exercises empty output, current-turn versus stale paths, and Node execution; [`test/verification-cli.test.js`](../../test/verification-cli.test.js) covers selected-check isolation and unavailable named checks. |
| Human-readable status, evidence, next check, and inventory reporting                                                  | [`omp-plugin/reporters.js`](../../omp-plugin/reporters.js)                                                                                             | [`test/reporters.test.js`](../../test/reporters.test.js) and [`test/reporter-cli.test.js`](../../test/reporter-cli.test.js) cover multiline evidence, mixed-result filtering, JSON metadata, successful silence, unavailable checks, and invalid reporter selection.                               |
| Supplied semantic contract/source validation and current evidence capture                                             | [`omp-plugin/semantic-contracts.js`](../../omp-plugin/semantic-contracts.js), [`omp-plugin/semantic-context.js`](../../omp-plugin/semantic-context.js) | [`test/semantic-evaluations.test.js`](../../test/semantic-evaluations.test.js) covers unavailable guidance/context, README and source changes, exact citations, and deleted untracked source.                                                                                                      |
| Private request identity, freshness, consumption, overlap, and required-provider handling                             | [`omp-plugin/semantic-evaluations.js`](../../omp-plugin/semantic-evaluations.js), [`omp-plugin/verifications.js`](../../omp-plugin/verifications.js)   | The semantic regression suite covers tampering, replay, supersession, overlapping requests, missing providers, and bounded exceptions. Native QA separately proves actual model judgment and primary correction.                                                                                   |

The implementation is the authority for current behavior, tests are evidence for their explicit scenarios, and project docs describe intended contracts. A passing test suite is not proof of uncovered behavior.

### Native QA Evidence Attribution

The [release procedure](../../README.md#development-and-release) distinguishes plugin loading and completion from actual check evidence. Tie fresh-process evidence to the selected checkout, changed paths, check, and accepted request result.

## Learner Promotion Path

The [OMP Learner project](https://github.com/klondikemarlen/omp-learner) captures high-confidence style and concept feedback in OMP memory and reviewable tickets. It must not silently turn an observation into executable policy. The intended promotion path is:

```text
user correction or repeated feedback
  -> learner memory and/or reviewable ticket
  -> accepted shared rule or project rule
  -> explicit deterministic manifest or versioned agentic standards contract
  -> verifier evidence
```

Deterministic checks belong in manifests when a rule has a bounded, reproducible signal. Qualitative standards remain with their guidance owner unless accepted as an explicit agentic contract with a quality standard, required context, and a rubric. A Learner guidance-coverage note proves neither that such a check exists nor that current code was evaluated; accepting a missing-verification proposal does not require adding another copy of the rule.

## Related Feature Tickets

- [OMP Verifier #82](https://github.com/klondikemarlen/omp-verifier/issues/82) — consume installed plugin verification manifests.
- [MSSRT #227](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/issues/227) — expose reusable Marlen-specific checks.
- [OMP Learner #99](https://github.com/klondikemarlen/omp-learner/issues/99) — promote accepted lessons into reviewable verifier-check proposals.
- [OMP Verifier #130](https://github.com/klondikemarlen/omp-verifier/issues/130) and [MSSRT #513](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/issues/513) — supplied semantic standards, current evidence, and correction/re-verification.

## Release

Release ownership runs issue → issue-named branch → linked draft PR → complete self-review → focused QA and `npm run release:check` → resolved feedback and required checks → merge commit → synchronized `main` → remote reinstall → fresh-process installed behavior.

Verify lifecycle changes with the native plugin install and uninstall commands in an isolated profile, then exercise installed behavior and real-key completion in a fresh process.
