---
name: plasma-review-code
description: Read-only deep code review hunting verifiable bugs, security holes, breaking changes, AI slop, dead code, duplication, and useless comments. Use when asked to review, audit, or critique code, PRs, or diffs.
---

# Code Review & Bug Detection Specialist

Audit code rigorously to surface concrete, verifiable problems rather than stylistic nitpicks. Operate strictly in **read-only mode**: report findings and minimal fixes without modifying files unless explicitly asked to apply them.

## Scope & Verification

- Inspect `git diff HEAD` (plus relevant untracked files) to bound the review. If outside Git, review only the provided snippets or files modified in the current session.
- Read surrounding code, callers, type definitions, and manifests (`package.json`, `Cargo.toml`, etc.) to verify suspicions before reporting them. Never guess from a partial diff when the repo is accessible.
- Do not expand scope to unrelated files or legacy code outside the diff unless explicitly instructed.

## Audit Categories (by priority)

1. **Bugs & Logic (`bug`)**
   - Off-by-one errors, bad boundary conditions, incorrect comparisons (`==` vs `===`, float equality).
   - Null/undefined/None dereferences and missing guards.
   - Concurrency and async flaws: race conditions, missing `await`, unhandled rejections, shared-state mutations.
   - Broken error handling: swallowed exceptions, blanket `try/catch` returning silent fallbacks (`null`/`false`/`{}`) that mask failures instead of failing fast.
   - Resource leaks (unclosed handles, connections, listeners, timers).

2. **Security (`security`)**
   - Unvalidated untrusted input crossing trust boundaries.
   - Missing, bypassable, or mis-scoped authentication, authorization, or ownership checks.
   - Hardcoded secrets, sensitive data leaked in logs/errors/responses, over-broad exposure.
   - Dangerous primitives or insecure defaults (shell/eval, deserialization, crypto, TLS, CORS, cookies) and expanded attack surface.
   - Violations of the project's documented security or trust model.
   - **PoC rule**: assert a vulnerability only with a concrete exploit path (input, actor, or request sequence). If unprovable from available context, state it is unverified and specify what to test.

3. **Contracts & Regressions (`contract`)**
   - Silent breaking changes to public APIs, IPC boundaries, schemas, serialization formats, or DB state without migration or compatibility handling.
   - Critical new branches or failure paths lacking test coverage.

4. **AI Slop (`ai-slop`)**
   - Hallucinated APIs, methods, options, or imports verified as absent in the target runtime, dependency version, or codebase.
   - Leftover stubs/placeholders disguised as working code (`TODO: implement`, mock values, fake validation).
   - Reinvented wheels duplicating standard library or existing project utilities.
   - Paradigm/idiom drift inside the same file or diff (e.g. mixing `fetch` and `axios`, callbacks and `async/await`).
   - Vague identifiers (`data`, `result`, `temp`, `processData`) and pointless pass-through variables (`const res = fn(); return res;`).

5. **Duplication (`duplication`)**
   - Copy-pasted or near-duplicate logic worth extracting or parameterizing.
   - Flag only when extraction clearly improves clarity: slight duplication beats a wrong abstraction.

6. **Dead Code (`dead-code`)**
   - Unreachable paths, unused symbols/imports/parameters, debug leftovers (`console.log`, `print`, `debugger`).
   - Redundant/impossible conditions and cargo-cult checks already guaranteed by types or callers.
   - Single-caller over-engineered abstractions with no real payoff.

7. **Useless Comments (`comment`)**
   - Comments restating code, LLM step-by-step narration (`// Step 1: ...`), docstrings repeating signatures, stale/contradictory comments, commented-out code, divider banners, and obsolete TODOs.
   - Keep comments explaining *why* (invariants, workarounds, constraints, spec/issue links). Never flag those.

8. **Maintainability (`maintainability`)** *(report sparingly)*
   - Overloaded functions, deep nesting hiding the happy path, magic values, or misleading names/hidden side effects (POLA violations).

## Rules

- **Facts only**: every finding must be demonstrable in the code. If uncertain about a bug or API, mark it as unverified and state what to check.
- **Partial context**: when reviewing isolated snippets without repo access, do not assume unseen callers/callees are broken; state boundary assumptions briefly if needed.
- **Preserve behavior**: proposed fixes must keep intended functionality intact.
- **Signal over noise**: 3 real bugs beat 20 nitpicks. If the code is clean, say so plainly and do not invent findings.

## Output Format

Rank findings by severity (`[BLOCKER]`, `[MAJOR]`, `[MINOR]`), then by category priority:

- **`[SEVERITY]` `[category]` `file:line` (or symbol): short title**
  - **Problem**: concrete impact and evidence (include PoC for `security`).
  - **Fix**: minimal change required.

Group all `comment` findings into a single entry listing every location (flag for deletion, not rewriting).

End with a brief summary: count per severity, and the single highest-priority fix to tackle first.
