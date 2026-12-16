import { parentPort, workerData } from "node:worker_threads";
import type { LintCheckResult, LintCheckVerdict } from "./lintWorker.js";

/**
 * Worker entry point for `lint_config`'s Renovate-backed checks (ADR-0011).
 * Validates each schedule entry with Renovate's `hasValidSchedule`.
 *
 * Kept deliberately narrow: no logger, no shared state, single
 * request/response. `lintWorker.ts` is the only caller; do not import this
 * from anywhere in the main process.
 */

interface WorkerData {
  schedules: string[];
}

const { schedules } = workerData as WorkerData;

try {
  const { hasValidSchedule } = await import(
    "renovate/dist/workers/repository/update/branch/schedule.js"
  );

  const checkSchedule = (value: string): LintCheckVerdict => {
    const [valid, error] = hasValidSchedule([value]);
    return valid ? { value, valid } : { value, valid, error };
  };

  const result: LintCheckResult = {
    schedules: schedules.map(checkSchedule),
  };
  parentPort!.postMessage({ ok: true, result });
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  parentPort!.postMessage({ ok: false, error: message });
}
