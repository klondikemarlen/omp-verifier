# Require independent evidence before lowering a rule’s tier

**2026-12-21 · Keep Configuration Intent in Quality.** Luna is the first Balanced candidate. Neither tested local Qwen route qualifies for Budget. This is a decision about the evidence for this rule, not a minimum model size or a change to OMP routing. MSSRT owns rule classifications; Verifier applies them.

The [initial six-rule trial](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/issues/2317#issuecomment-7846167522) found 15 of 16 correct results on Luna and none on Qwen 1.7B. Configuration Intent also needs the requested change and the actual before and after files. A stronger model cannot replace missing evidence.

With [checkout evidence fixed](https://github.com/klondikemarlen/omp-verifier/pull/561), the [automatic Luna worker](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/issues/2317#issuecomment-7920514850) got all three valid edits and all three defects right, including locations. These were reconstructed pairs, not independent holdouts. In the [local replays after restarting Ollama](https://github.com/klondikemarlen/marlens-skills-rules-and-tools/issues/2317#issuecomment-7921727373), Qwen3 0.6B and Qwen3.5 4B each returned six BLOCKED results. Timeouts, invalid assessments and citation failures are not twelve wrong judgments.

Reconsider when new valid and defective edits, with expected outcomes fixed in advance, pass through the intended automatic worker with correct citations and no fallback. Evaluate other rules separately. A capture-only probe proves input availability, not model accuracy.
