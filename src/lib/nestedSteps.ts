/**
 * Marker for an object below the root whose own `extends` the resolver
 * expanded (`packageRules[0].extends`, `lockFileMaintenance.extends`, …).
 * Renovate's `resolveConfigPresets` folds such an object's presets and own keys
 * with `mergeChildConfig`; the main process cannot call that, so the resolver
 * leaves `{ [NESTED_STEPS_KEY]: configs }` in place of the object and the merge
 * worker folds it before the top-level fold. Angle brackets never appear in a
 * Renovate option name, so the key cannot collide with real config.
 *
 * Shared by the main process and `mergeWorkerImpl.ts`; imports nothing.
 */
export const NESTED_STEPS_KEY = "<nested-steps>";

type Fold = (configs: Record<string, unknown>[]) => Record<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasNestedSteps(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasNestedSteps);
  if (!isPlainObject(value)) return false;
  if (NESTED_STEPS_KEY in value) return true;
  return Object.values(value).some(hasNestedSteps);
}

/** Replace every marker, innermost first, with `fold` of its configs. */
export function materializeNestedSteps(value: unknown, fold: Fold): unknown {
  if (Array.isArray(value)) return value.map((v) => materializeNestedSteps(v, fold));
  if (!isPlainObject(value)) return value;
  const marker = value[NESTED_STEPS_KEY];
  if (Array.isArray(marker)) {
    return fold(
      marker.map((c) => materializeNestedSteps(c, fold) as Record<string, unknown>),
    );
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = materializeNestedSteps(v, fold);
  return out;
}
