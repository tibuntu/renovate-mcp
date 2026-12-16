import { DEFAULT_WORKER_TIMEOUT_MS, runRenovateWorker } from "./renovateWorker.js";

/**
 * Checks `lint_config`'s schedule strings and `/…/` patterns with Renovate's
 * own code in a worker thread (ADR-0011): `hasValidSchedule` from
 * `renovate/dist/workers/repository/update/branch/schedule.js` and
 * `getRegexPredicate` / `regEx` from `renovate/dist/util/string-match.js` and
 * `renovate/dist/util/regex.js` (RE2 when Renovate can load it, as at run time).
 * Patterns are compiled, never executed against input.
 *
 * Same worker-isolation invariant as the other carve-outs: the main process
 * never imports `renovate`. Callers fall back to the offline heuristic when the
 * worker fails, and say so.
 */

export interface LintCheckInput {
  /** Single schedule entries; each is validated on its own. */
  schedules: string[];
  /** Raw `/…/`, `/…/i` or `!/…/` values. */
  patterns: string[];
  timeoutMs?: number;
}

export interface LintCheckVerdict {
  value: string;
  valid: boolean;
  /** Renovate's message when `valid` is false. */
  error?: string;
}

export interface LintCheckResult {
  schedules: LintCheckVerdict[];
  patterns: LintCheckVerdict[];
}

/**
 * Worker entry, resolved per call. Overridable via
 * `RENOVATE_MCP_LINT_WORKER_ENTRY` for the same reason as the other workers:
 * vitest loads this module as TS source under `src/`, where the compiled
 * sibling `.js` does not exist.
 */
function workerEntry(): string | URL {
  return (
    process.env.RENOVATE_MCP_LINT_WORKER_ENTRY ?? new URL("./lintWorkerImpl.js", import.meta.url)
  );
}

/** Throws `WorkerTimeoutError` on timeout or a plain Error on worker failure. */
export async function runLintChecks(input: LintCheckInput): Promise<LintCheckResult> {
  const { timeoutMs, ...data } = input;
  const { result } = await runRenovateWorker<{ result: LintCheckResult }>(workerEntry(), data, {
    timeoutMs: timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS,
    label: "lint check",
  });
  return result;
}
