# 0011. Worker-isolated Renovate schedule checks for `lint_config`

**Date:** 2026-12-16

**Status:** Accepted

## Context

`lint_config` promises to catch invalid schedules. In 3.0.0 `invalid-schedule` was a hand-maintained heuristic: any whole word from a list of about 70 later-grammar tokens (`every`, `on`, `at`, `day`, …) made a string pass, so `every blue moon`, `on a whim` and `at some point` were all "valid". Renovate's parser rejects them and Renovate then runs at any time.

A faithful check needs Renovate's own code: schedule validity is `hasValidSchedule` (`dist/workers/repository/update/branch/schedule.js`): Renovate's `scheduleMappings`, `fixShortHours`, `@breejs/later`'s text parser, the cron detection and the "no minutes" / "needs months, days or time" rules. ADR-0007 already rejected reimplementing it.

The main process never imports `renovate` (CLAUDE.md), and a new worker carve-out needs its own ADR.

## Considered Options

### Option 1: Improve the offline heuristic

Tighten the schedule token list.

**Cons:** a tighter token list is still a guess at `later`'s grammar, and either direction of error (false positive at `error` severity, or the current false negatives) is bad.

### Option 2: Reuse the `explain_schedule` worker

Add a validate-only mode to `scheduleWorkerImpl.ts`.

**Cons:** ADR-0007 deliberately keeps that worker to evaluating windows for one schedule; lint needs a different request shape (many entries, validity only), and other lint checks that need Renovate's code would have no home there.

### Option 3: A dedicated lint worker (chosen)

`src/lib/lintWorker.ts` + `src/lib/lintWorkerImpl.ts`, driven by the shared `runRenovateWorker`. One round-trip per `lint_config` call validates every collected schedule entry with `hasValidSchedule([entry])`.

## Decision

**We will use Option 3.** `lintConfig()` stays a synchronous offline pass (and still runs the schedule heuristic). `lintConfigWithRenovate()` collects schedule entries (`schedule` and `automergeSchedule`, which Renovate evaluates with the same parser) from the same walk, asks the worker, and replaces the heuristic `invalid-schedule` findings with Renovate's verdicts. The tool handler is async.

When the worker fails or times out, the offline result stands and the tool output carries a `warnings` entry saying that schedules were checked heuristically. Unlike `explain_schedule`, `lint_config` has a useful result without the worker, so it degrades instead of failing.

A config with no schedule never spawns the worker.

## Consequences

**Easier:**
- `invalid-schedule` agrees with Renovate's validator and reports Renovate's own message.
- The tool stays offline and never shells out: the worker imports a library, it does not spawn the CLI.

**Harder:**
- A sixth worker-isolated `renovate` import. Lint results are version-coupled to the installed Renovate.
- The first `lint_config` call with a schedule pays a worker cold start.

**Tradeoffs accepted:**
- Each schedule entry is validated on its own. Renovate validates the array and skips everything when the first entry is `at any time`; the per-entry check flags an invalid later entry anyway, which is what a lint should do.

**Follow-ups (completed with this decision):**
- `src/lib/lintWorker.ts`, `src/lib/lintWorkerImpl.ts` (the schedule module's shim already exists).
- `RENOVATE_MCP_LINT_WORKER_ENTRY` in `vitest.config.ts`; unit tests for the worker and the fallback.
- `CLAUDE.md`, `docs/architecture.md`, `docs/tools.md#lint_config` updated.
