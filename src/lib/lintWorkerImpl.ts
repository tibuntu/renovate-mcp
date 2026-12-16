import { parentPort, workerData } from "node:worker_threads";
import type { LintCheckResult, LintCheckVerdict } from "./lintWorker.js";

/**
 * Worker entry point for `lint_config`'s Renovate-backed checks (ADR-0011).
 * Validates each schedule entry with Renovate's `hasValidSchedule` and compiles
 * each `/…/` pattern the way Renovate's matchers do (`getRegexPredicate`, which
 * strips `!` and the slashes and calls `regEx` with the `i` flag for `/…/i`).
 * A pattern is only compiled, never run against input.
 *
 * Kept deliberately narrow: no logger, no shared state, single
 * request/response. `lintWorker.ts` is the only caller; do not import this
 * from anywhere in the main process.
 */

interface WorkerData {
  schedules: string[];
  patterns: string[];
}

const { schedules, patterns } = workerData as WorkerData;

try {
  const { hasValidSchedule } = await import(
    "renovate/dist/workers/repository/update/branch/schedule.js"
  );
  const { getRegexPredicate } = await import("renovate/dist/util/string-match.js");
  const { regEx } = await import("renovate/dist/util/regex.js");

  const checkSchedule = (value: string): LintCheckVerdict => {
    const [valid, error] = hasValidSchedule([value]);
    return valid ? { value, valid } : { value, valid, error };
  };

  const checkPattern = (value: string): LintCheckVerdict => {
    if (getRegexPredicate(value)) return { value, valid: true };
    // getRegexPredicate swallows the reason; recompile the body for it.
    const body = value.replace(/^!?\//, "").replace(/\/i?$/, "");
    let error = "Renovate could not compile this pattern";
    try {
      regEx(body, value.endsWith("i") ? "i" : undefined);
    } catch (err) {
      const e = err as { validationMessage?: string; message?: string };
      error = e.validationMessage ?? e.message ?? error;
    }
    return { value, valid: false, error };
  };

  const result: LintCheckResult = {
    schedules: schedules.map(checkSchedule),
    patterns: patterns.map(checkPattern),
  };
  parentPort!.postMessage({ ok: true, result });
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  parentPort!.postMessage({ ok: false, error: message });
}
