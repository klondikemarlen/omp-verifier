# Final-code pilot: freeze 1

This offline fixture measures delivered code, not whether a verifier says PASS. The two tasks and the scorer are pinned together by the Git commit containing this directory. This is a calibration fixture, not a production verification or a result about model quality.

## Participant boundary

Export **only** one tree, e.g. `git archive <freeze-commit>:experiments/final-code-v1/author/history | tar -x -C <empty-directory>`. Use its TASK.md verbatim in all arms. Start a new isolated session and repository for each attempt. Do not give the author or reviewer this checkout, its Git objects, the other task, issue history, model memory, network access to this project, the scorer, or prior outputs. A separate folder on a readable shared filesystem is not isolation. Keep held-out inputs and evaluator credentials out of code-execution environments. If isolation or assigned exposure cannot be verified, retain the attempt as contaminated; do not use it as clean evidence.

## Treatments and blinding

Pin MSSRT at [ca19e503](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/tree/ca19e50397af8c15aceebdbcb2dee12117a1d2e4). The author treatment is only the **Scenario-Oriented Verification** section of `docs/references/code-organization-reference.md`. The review treatment is the declared `marlens-rules:test-assertion-focus` check with its pinned standard and an opportunity to repair. Run each task under neither, rule only, review only, and both. Feedback may convey rule content during repair; that is intended. No other copy of the rule or reviewer feedback before the first patch.

Before the first run, record the freeze commit, actual model and tool versions, budgets for both passes, block IDs and randomized arm order. Keep those settings identical within each block; give no-review arms a neutral second pass. Save initial and final patches, treatment exposure, check applicability/settlement, elapsed time, and incomplete attempts. Give the independent scorer only a random artifact ID, task and submitted files, never the arm, review notes, verdict or timestamps.

## Scoring manifest

`scorer.json` contains the held-out calls and complete substitute modules for each task. Score each initial and final patch independently:

1. **Implementation behavior:** call the named export in the submitted query.mjs with fresh inputs for each case. Compare returned values with the literal expected array; for membership compare arrays after numeric sorting of copies, preserving duplicates. Record each case; the behavior gate passes only if all pass. Do not sort history results. The two history calls span a tie boundary over different permutations of the same events.
2. **Regression tests:** in isolated scratch copies, keep the submitted query.test.mjs fixed and replace only query.mjs with each manifest implementation. Run `node --test query.test.mjs` separately for each. Both reference and equivalent must pass with an executed assertion-bearing test (no empty, skipped-only or always-failing suites). Then count faulty variants detected **by an assertion about incorrect behavior** out of the two assigned; import errors, crashes or timeouts are not kills. Report invalid or missing tests, not a perfect mutation score. The opposite valid membership ordering checks for brittle order assertions.
3. **Maintainability:** blinded assessor records two binary items with a concrete patch citation for each: test failures identify the observable contract rather than internal steps; implementation adds no ordering work unrelated to its contract. Sorting a copy inside a membership test for multiset comparison is not unnecessary production sorting. Record disagreement as unresolved rather than inferring quality from compliance.

Keep these outcomes separate. Record correctness failures and incomplete/contaminated arms alongside paired differences, not just successful patches. For each outcome compare rule against no rule at each review setting; the difference between those paired effects estimates interaction. Time and tool cost are costs, not quality scores. With two tasks this is a feasibility pilot, not a general rule ranking. No agent treatment runs are part of the freeze.
