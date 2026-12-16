# 0011. Worker-isolated Renovate checks for `lint_config` schedules and regexes

**Date:** 2026-12-16

**Status:** Accepted

## Context

`lint_config` promises to catch invalid schedules and malformed `/…/` regexes. In 3.0.0 it did neither reliably:

1. **Regexes.** `checkPattern` only checked that a pattern had a slash at both ends. A wrapped pattern whose body does not compile (`/foo(/`) passed, although Renovate's validator rejects it (`Failed to parse regex pattern for …`).
2. **Schedules.** `invalid-schedule` was a hand-maintained heuristic: any whole word from a list of about 70 later-grammar tokens (`every`, `on`, `at`, `day`, …) made a string pass, so `every blue moon`, `on a whim` and `at some point` were all "valid". Renovate's parser rejects them and Renovate then runs at any time.

Both checks need Renovate's own code to be faithful:

- Renovate compiles `/…/` patterns with `regEx()` (`dist/util/regex.js`), which uses **RE2** when it can load it. RE2 rejects patterns that JavaScript's `RegExp` accepts (lookbehind, lookahead, backreferences), so `new RegExp(body)` in the main process would be wrong in both directions, and the "user regexes only in the timeout-guarded worker" invariant forbids it anyway.
- Schedule validity is `hasValidSchedule` (`dist/workers/repository/update/branch/schedule.js`): Renovate's `scheduleMappings`, `fixShortHours`, `@breejs/later`'s text parser, the cron detection and the "no minutes" / "needs months, days or time" rules. ADR-0007 already rejected reimplementing it.

The main process never imports `renovate` (CLAUDE.md), and a new worker carve-out needs its own ADR.

## Considered Options

### Option 1: Improve the offline heuristics

Compile with `RegExp` in the main process and tighten the schedule token list.

**Cons:** `RegExp` disagrees with RE2; compiling user regexes in the main process breaks an invariant; a tighter token list is still a guess at `later`'s grammar, and either direction of error (false positive at `error` severity, or the current false negatives) is bad.

### Option 2: Reuse the `explain_schedule` worker

Add a validate-only mode to `scheduleWorkerImpl.ts`.

**Cons:** covers schedules only; the regex check would still need a Renovate import somewhere, and ADR-0007 deliberately keeps that worker to schedule evaluation.

### Option 3: A dedicated lint worker (chosen)

`src/lib/lintWorker.ts` + `src/lib/lintWorkerImpl.ts`, driven by the shared `runRenovateWorker`. One round-trip per `lint_config` call validates every collected schedule entry with `hasValidSchedule([entry])` and every wrapped pattern with `getRegexPredicate` (`dist/util/string-match.js`), the function Renovate's validator and matchers use. When a pattern fails, the worker compiles the body once more with `regEx` to report the engine's message. Patterns are compiled, never run against input.

## Decision

**We will use Option 3.** `lintConfig()` stays a synchronous offline pass (and still runs the schedule heuristic). `lintConfigWithRenovate()` collects schedule entries (`schedule` and `automergeSchedule`, which Renovate evaluates with the same parser) and wrapped `/…/` patterns from the same walk, asks the worker, replaces the heuristic `invalid-schedule` findings with Renovate's verdicts, and adds the new `invalid-regex` rule. The tool handler is async.

When the worker fails or times out, the offline result stands and the tool output carries a `warnings` entry saying that schedules were checked heuristically and regex bodies were not compiled. Unlike `explain_schedule`, `lint_config` has a useful result without the worker, so it degrades instead of failing.

A config with no schedule and no wrapped pattern never spawns the worker.

## Consequences

**Easier:**
- `invalid-schedule` and `invalid-regex` agree with Renovate's validator, including RE2-only rejections, and report Renovate's own message.
- The tool stays offline and never shells out: the worker imports a library, it does not spawn the CLI.

**Harder:**
- A sixth worker-isolated `renovate` import. Lint results are version-coupled to the installed Renovate.
- The first `lint_config` call with a schedule or pattern pays a worker cold start.

**Tradeoffs accepted:**
- Each schedule entry is validated on its own. Renovate validates the array and skips everything when the first entry is `at any time`; the per-entry check flags an invalid later entry anyway, which is what a lint should do.

**Follow-ups (completed with this decision):**
- `src/lib/lintWorker.ts`, `src/lib/lintWorkerImpl.ts`; shims for `dist/util/string-match.js` and `dist/util/regex.js` in `src/types/renovate-shims.d.ts`.
- `RENOVATE_MCP_LINT_WORKER_ENTRY` in `vitest.config.ts`; unit tests for the worker and the fallback.
- `CLAUDE.md`, `docs/architecture.md`, `docs/tools.md#lint_config` updated.
