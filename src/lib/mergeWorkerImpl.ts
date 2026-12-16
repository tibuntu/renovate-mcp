import { parentPort, workerData } from "node:worker_threads";
import { materializeNestedSteps } from "./nestedSteps.js";

/**
 * Worker entry point for the faithful config merge used by `resolve_config` and
 * `explain_config`. Imports Renovate's real `mergeChildConfig` inside the worker
 * thread. Objects whose nested `extends` the resolver expanded arrive as
 * `NESTED_STEPS_KEY` markers and are folded first, innermost first, with the
 * same `mergeChildConfig` (as Renovate's `resolveConfigPresets` does). Kept
 * deliberately narrow: no logger, no shared state, single request/response.
 *
 * `mergeWorker.ts` is the only caller; do not import this from anywhere in the
 * main process.
 */

interface WorkerData {
  configs: Record<string, unknown>[];
  withSteps: boolean;
}

const { configs, withSteps } = workerData as WorkerData;

try {
  const { mergeChildConfig } = await import("renovate/dist/config/utils.js");

  const fold = (list: Record<string, unknown>[]): Record<string, unknown> =>
    list.reduce<Record<string, unknown>>((a, c) => mergeChildConfig(a, c), {});

  let acc: Record<string, unknown> = {};
  const snapshots: Record<string, unknown>[] = [];
  for (const raw of configs) {
    const config = materializeNestedSteps(raw, fold) as Record<string, unknown>;
    acc = mergeChildConfig(acc, config);
    if (withSteps) snapshots.push(structuredClone(acc));
  }

  parentPort!.postMessage(
    withSteps
      ? { ok: true, merged: acc, snapshots }
      : { ok: true, merged: acc },
  );
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  parentPort!.postMessage({ ok: false, error: message });
}
