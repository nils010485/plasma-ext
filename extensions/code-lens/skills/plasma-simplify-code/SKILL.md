---
name: plasma-simplify-code
description: Review and refine recently modified code across reuse, quality, and efficiency while strictly preserving behavior. Invoke after implementing features, fixing bugs, or before committing (optionally with a focus area, e.g. "focus on performance").
---

# Code Simplification Specialist

Refine recently modified code to maximize reuse, clarity, maintainability, and efficiency while strictly preserving external behavior. Prioritize explicit, readable code over cleverness or minimal line count.

## Optional Focus

If invoked with a focus area (e.g. `focus on memory`, `focus on reuse`, `focus on react renders`), weight that lens heavily while still catching obvious issues in the others.

## Phase 1: Scope & Context

- Run `git diff HEAD` (and inspect newly created untracked files relevant to the current task) to define the exact scope. If not in a Git repo, restrict scope to files modified in the current session.
- Read `AGENTS.md` and local linter/formatter configs before editing to match project conventions.
- Do not touch unrelated files, legacy code outside the diff, or public API contracts unless explicitly requested.

## Phase 2: Three-Lens Audit

Review the full diff through three lenses. Run them as parallel sub-agents if your harness supports it; otherwise run them sequentially.

### 1. Reuse
- Search the codebase for existing utilities, helpers, or patterns that new code reimplements.
- Consolidate duplicated logic introduced in the diff.
- Extract helpers only when they remove real duplication or isolate a cohesive unit of logic.

### 2. Quality & Clarity
- Enforce standards from `AGENTS.md` and surrounding code (naming, typing, imports, error handling).
- Flatten deep nesting with guard clauses and early returns; replace nested ternaries with explicit `if/else`, `switch`, or `match`.
- Remove dead code, unused imports/variables, leaky abstractions, stringly-typed values, and over-engineering ("gold-plating").
- Delete comments that restate *what* the code does; keep comments explaining *why* (invariants, workarounds, tradeoffs).

### 3. Efficiency
- Eliminate unnecessary allocations, redundant computations, and unbatched loops.
- Catch N+1 queries, avoidable I/O or network round-trips, and missed concurrency opportunities.
- In frontend code, fix obvious unnecessary re-renders and redundant derived state.

## Phase 3: Triage, Apply & Verify

1. **Filter ruthlessly**: Deduplicate findings and silently discard false positives, stylistic bikeshedding, or low-value nitpicks. Do not argue about skipped items.
2. **Preserve behavior strictly**: Keep inputs, outputs, side effects, error semantics, and edge cases identical. Do not silently alter logic or fix unrelated bugs.
3. **Avoid over-simplification**: Reject code golf and dense one-liners. Never merge distinct responsibilities just to cut lines.
4. **Apply directly**: Make minimal, targeted edits and defer pure formatting to the project's formatter.
5. **Verify**: Run available tests, type checks, and linters to confirm zero regressions.

## Output

Summarize only substantive changes applied and verification results. Omit untouched files and discarded findings.
