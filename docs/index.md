# OMP Verifier Documentation

This package keeps its user and release guidance at the repository root, the feature inventory under `docs/design/`, and durable architecture material under `docs/references/`.

- [README](../README.md) — product scope, installation, commands, configuration, and release QA.
- [Committing](../COMMITTING.md) — scoped commit-message and release-branch rules.
- [Feature Inventory](design/feature-inventory.md) — quick guide, full feature specification, and stable IDs for discussing product decisions.
- [Model tier decision](decisions/model-tiers.md) — what the smaller-model trials established and when to reconsider.
- [Report delivery diagrams](design/reporter/reports.md) — how edits, agent turns and slash commands reach the terminal, and why repeated blockers used to produce separate cards.
- Reporter designs: [Vitest-style reports](design/reporter/vitest.html) and [early alternatives](design/reporter/index.html). Open the HTML files locally to see the layouts. These are design references, not live results.
- [Verifier Concepts Reference](references/verifier-concepts-reference.md) — runtime lifecycle, discovery and execution inputs, result/evidence semantics, ownership boundaries, and source/test proof map.
- [Ticket priorities](references/ticket-priorities.md) — how maintainers rank blockers and speed bugs, group related work, and investigate recurring defects.

## Authority and Publication

The concepts reference links current implementation and tests: source defines observed behavior, and tests are evidence only for the scenarios they exercise. The README remains the user-facing product and release guide.

This repository is public and is the publication boundary for these docs. If a documentation site is added, select its public inputs explicitly with an allowlist rather than publishing the entire `docs/` tree implicitly.
