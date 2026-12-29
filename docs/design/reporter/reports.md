# Verifier report delivery

If a check appears twice, first identify what owns the report: an edit, an agent turn, or an explicit command. A single renderer cannot prevent duplicates if callers send separate messages.

## Current OMP report paths

![Automatic edits, agent runs and slash commands converge on the same message builder and renderer.](delivery.png)

[Mermaid source](delivery.mmd) · [Message delivery](../../../omp-plugin/show-automatic-report.js) · [Slash command](../../../omp-plugin/index.js)

The diagram follows styled check results, not help text, review pages or standalone CLI output. A passing agent rerun clears the matching finding without clearing unrelated scopes. Bash keeps full output if the panel cannot retain the report. See [CLI handoff](../../../bin/cli-output.js) and [agent report tests](https://github.com/klondikemarlen/omp-verifier/blob/main/test/agent-run-report.test.js).

## Automatic edit lifecycle

![Freshness and tier checks decide which results can appear. Clean edits stay quiet.](automatic.png)

[Mermaid source](automatic.mmd) · [Edit coordinator](../../../omp-plugin/automatic-budget.js) · [Report formatting](../../../omp-plugin/reporters.js) · [Automatic review tests](https://github.com/klondikemarlen/omp-verifier/blob/main/test/automatic-model-review.test.js)

This is the normal edit path, not an explicit expansion or a setup error. If Automatic is switched off during review, eligible local findings can still appear. Grouping changes the explanation, not the check count. Different evidence or expansion commands keep blockers separate. Ctrl+O toggles details in the same card.

## Historical failure: one card per finding

![Before 1.91.2, three checks could publish the same missing-evidence explanation in three cards.](before.png)

[Mermaid source](before.mmd) · [Original report and acceptance criteria](https://github.com/klondikemarlen/omp-verifier/issues/618) · [Fix and terminal captures](https://github.com/klondikemarlen/omp-verifier/pull/619)

## Updating the diagrams

Edit the `.mmd` files here, then regenerate the PNGs from this directory with Mermaid CLI and Chrome:

```sh
for diagram in before delivery automatic; do
  npx --yes @mermaid-js/mermaid-cli@12.2.0 -i "$diagram.mmd" -o "$diagram.png" -s 2 -b white
done
```

Check labels and arrows at reading size. Commit each changed source and its render together.
