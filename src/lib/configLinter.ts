import { ALL_MANAGERS, CUSTOM_MANAGERS } from "../data/managers.generated.js";
import {
  DATASOURCES,
  DATASOURCES_WITHOUT_RELEASE_TIMESTAMP,
} from "../data/datasources.generated.js";
import {
  DEPRECATED_KEYS,
  DEPRECATED_NESTED_KEYS,
  DEPRECATED_PACKAGE_RULE_KEYS,
  type DeprecatedKeyEntry,
} from "../data/migrations.generated.js";
import { OPTIONS } from "../data/options.generated.js";
import { runLintChecks } from "./lintWorker.js";
import { isRecord } from "./util.js";

export const LINT_RULE_IDS = [
  "dead-regex-missing-slash",
  "invalid-regex",
  "unwrapped-regex",
  "matchManagers-unknown-name",
  "matchDatasources-unknown-name",
  "deprecated-key",
  "automerge-without-automerge-type",
  "empty-extends",
  "contradictory-disabled-with-package-rules",
  "package-rule-without-action",
  "invalid-schedule",
  "automerge-includes-major",
  "duplicate-package-rule-matchers",
  "host-rule-inline-secret",
  "schedule-without-timezone",
  "package-rule-labels-overrides",
  "release-age-without-timestamp",
  "global-only-option",
] as const;
export type LintRuleId = (typeof LINT_RULE_IDS)[number];

export interface LintFinding {
  ruleId: LintRuleId;
  severity: "error" | "warn";
  path: string;
  value: string;
  message: string;
  suggestion?: string;
}

const REGEX_AWARE_FIELDS = new Set<string>([
  "matchPackageNames",
  "matchDepNames",
  "matchSourceUrls",
  "matchCurrentVersion",
]);

const MANAGER_FIELDS = new Set<string>(["matchManagers", "excludeManagers"]);

const VALID_MANAGER_NAMES: ReadonlySet<string> = new Set([
  ...ALL_MANAGERS,
  ...CUSTOM_MANAGERS.map((m) => `custom.${m}`),
]);

const VALID_DATASOURCES: ReadonlySet<string> = new Set(DATASOURCES);

const NO_TIMESTAMP_DATASOURCES: ReadonlySet<string> = new Set(
  DATASOURCES_WITHOUT_RELEASE_TIMESTAMP,
);

const DEPRECATED_KEY_LOOKUP: ReadonlyMap<string, DeprecatedKeyEntry> = new Map(
  DEPRECATED_KEYS.map((e) => [e.oldKey, e]),
);

// Matcher keys Renovate's PackageRulesMigration rewrites inside each rule.
const DEPRECATED_RULE_KEY_LOOKUP: ReadonlyMap<string, DeprecatedKeyEntry> = new Map(
  DEPRECATED_PACKAGE_RULE_KEYS.map((e) => [e.oldKey, e]),
);

const DEPRECATED_KEY_CONTAINERS = ["packageRules", "hostRules", "customManagers"] as const;

/** Pushes a finding for each deprecated key inside an object option of `obj`. */
function checkNestedDeprecatedKeys(
  obj: Record<string, unknown>,
  prefix: string,
  findings: LintFinding[],
): void {
  for (const entry of DEPRECATED_NESTED_KEYS) {
    const inner = obj[entry.parent];
    if (isRecord(inner) && Object.hasOwn(inner, entry.oldKey)) {
      findings.push(makeDeprecatedKeyFinding(entry, `${prefix}${entry.parent}.${entry.oldKey}`));
    }
  }
}

// Schedule-validation heuristic: the offline fallback only. `lint_config`
// validates every schedule with Renovate's own `hasValidSchedule` in the lint
// worker (`lintConfigWithRenovate`, ADR-0011) and drops these findings when the
// worker answers. Behavioral source of truth:
//   `node_modules/renovate/dist/workers/repository/update/branch/schedule.js`
// Renovate parses `schedule` strings via `@breejs/later` (a small natural-language
// DSL) with a cron fallback via `croner`. Cron parsing in Renovate REQUIRES the
// minutes field to be exactly `*` — non-`*` minutes are explicitly rejected
// (per the `hasValidSchedule` checks in that file). When parsing fails Renovate
// treats it as "at any time" and logs a warning, which is the silent footgun
// this rule catches.
//
// This is a hand-maintained snapshot of later's grammar.
// We deliberately do NOT import `renovate` or `@breejs/later` at runtime
// (CLAUDE.md invariant), so the anchor-token list is curated from later's
// grammar (https://github.com/breejs/later/blob/master/src/parse/text.js) with
// a deliberate bias toward false negatives over false positives: a non-later
// string that happens to contain one of these anchor tokens gets a free pass,
// but every plausible later-text input will contain at least one of them.
// Drift guard: test/unit/allowListDrift.test.ts parses each token (in a minimal
// phrase) with the `@breejs/later` Renovate ships, so a token the grammar does
// not know can't sneak in or linger after a bump.

// Special-cased sentinels meaning "no schedule". Renovate treats these as
// always-on.
const SCHEDULE_ANY_TIME: ReadonlySet<string> = new Set(["", "at any time"]);

// Literal phrases Renovate explicitly maps in its `scheduleMappings` table
// (see `schedule.js`). Always accepted regardless of anchor-token matching.
const SCHEDULE_MAPPING_LITERALS: ReadonlySet<string> = new Set([
  "every month",
  "monthly",
]);

// Lowercase tokens. Presence of at least one (whole-word, case-insensitive)
// makes a non-cron string plausibly-later-text. Curated from later's grammar.
export const LATER_TEXT_ANCHOR_TOKENS: ReadonlySet<string> = new Set([
  // Time anchors
  "am",
  "pm",
  "before",
  "after",
  "between",
  // Frequency
  "every",
  "on",
  "at",
  // Day names
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "mon",
  "tue",
  "tues",
  "wed",
  "thu",
  "thur",
  "thurs",
  "fri",
  "sat",
  "sun",
  // Month names (full)
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  // Month abbreviations
  "jan",
  "feb",
  "mar",
  "apr",
  "aug",
  "sept",
  "oct",
  "nov",
  "dec",
  // Period words
  "day",
  "days",
  "week",
  "weeks",
  "weekday",
  "weekend",
  "month",
  "months",
  "year",
  "years",
  "hour",
  "hours",
  "minute",
  "minutes",
]);

// Cron-shape: 5 or 6 whitespace-separated fields, every char in `[0-9*/,\-]`,
// FIRST field is exactly `*` (Renovate explicitly rejects non-`*` minutes).
// 6-field form covers cron variants with a leading seconds field, which
// `croner` accepts.
const SCHEDULE_CRON_SHAPE = /^\*\s+([0-9*/,\-]+\s+){3,4}[0-9*/,\-]+$/;

function isPlausiblySchedule(value: string): boolean {
  if (SCHEDULE_ANY_TIME.has(value)) return true;
  const lower = value.toLowerCase();
  if (SCHEDULE_MAPPING_LITERALS.has(lower)) return true;
  if (SCHEDULE_CRON_SHAPE.test(value)) return true;
  // Anchor-token check: split on any run of non-letter chars, look for any
  // recognized later-grammar token.
  for (const token of lower.split(/[^a-z]+/)) {
    if (token && LATER_TEXT_ANCHOR_TOKENS.has(token)) return true;
  }
  return false;
}

/** Schedule keys Renovate parses with the same parser (`isScheduledNow`). */
const SCHEDULE_KEYS = new Set<string>(["schedule", "automergeSchedule"]);

interface LintTarget {
  path: string;
  value: string;
}

/** Values the Renovate-backed pass re-checks, collected by the same walk. */
interface LintTargets {
  schedules: LintTarget[];
  patterns: LintTarget[];
}

export interface LintResult {
  findings: LintFinding[];
  /** Set when the Renovate-backed checks could not run. */
  warnings: string[];
}

/**
 * Offline lint pass. Schedules are checked with a token heuristic and `/…/`
 * pattern bodies are not compiled; `lintConfigWithRenovate` replaces both with
 * Renovate's own checks.
 */
export function lintConfig(config: unknown): LintFinding[] {
  return lintOffline(config).findings;
}

function lintOffline(config: unknown): { findings: LintFinding[]; targets: LintTargets } {
  const findings: LintFinding[] = [];
  const targets: LintTargets = { schedules: [], patterns: [] };
  walk(config, "", findings, targets);
  checkDeprecatedKeys(config, findings);
  checkAutomergeWithoutType(config, findings);
  checkContradictoryDisabled(config, findings);
  checkPackageRuleWithoutAction(config, findings);
  checkAutomergeIncludesMajor(config, findings);
  checkDuplicatePackageRuleMatchers(config, findings);
  checkHostRuleInlineSecret(config, findings);
  checkDatasourceTemplates(config, findings);
  checkScheduleWithoutTimezone(config, findings);
  checkPackageRuleLabelsOverrides(config, findings);
  checkReleaseAgeWithoutTimestamp(config, findings);
  checkGlobalOnlyOptions(config, findings);
  return { findings, targets };
}

/**
 * Full lint pass: the offline rules, with schedules validated by Renovate's
 * `hasValidSchedule` and `/…/` patterns compiled by Renovate's `regEx` in the
 * lint worker (ADR-0011). When the worker fails, the offline heuristic result
 * stands and a warning says so.
 */
export async function lintConfigWithRenovate(
  config: unknown,
  options: { timeoutMs?: number } = {},
): Promise<LintResult> {
  const { findings, targets } = lintOffline(config);
  const { schedules, patterns } = targets;
  if (schedules.length === 0 && patterns.length === 0) return { findings, warnings: [] };

  let checked;
  try {
    checked = await runLintChecks({
      schedules: schedules.map((t) => t.value),
      patterns: patterns.map((t) => t.value),
      timeoutMs: options.timeoutMs,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      findings,
      warnings: [
        `Renovate's schedule and regex checks could not run (${message}); schedules were checked with an offline heuristic that misses many invalid strings, and \`/…/\` pattern bodies were not compiled. Run validate_config for an authoritative check.`,
      ],
    };
  }

  const out = findings.filter((f) => f.ruleId !== "invalid-schedule");
  checked.schedules.forEach((verdict, i) => {
    const target = schedules[i];
    if (!target || verdict.valid) return;
    out.push(makeScheduleFinding(target.value, target.path, verdict.error));
  });
  checked.patterns.forEach((verdict, i) => {
    const target = patterns[i];
    if (!target || verdict.valid) return;
    out.push({
      ruleId: "invalid-regex",
      severity: "error",
      path: target.path,
      value: target.value,
      message:
        `'${target.value}' is wrapped in '/…/' but Renovate cannot compile it` +
        (verdict.error ? ` (${verdict.error})` : "") +
        ". Renovate's config validation rejects it. Renovate compiles patterns with RE2 when available, which has no lookaround (`(?=`, `(?<=`, …) and no backreferences.",
    });
  });
  return { findings: out, warnings: [] };
}

function isSelectorKey(key: string): boolean {
  return (
    key.startsWith("match") ||
    key.startsWith("exclude") ||
    key === "paths" ||
    key === "excludePaths"
  );
}

function checkPackageRuleWithoutAction(
  config: unknown,
  findings: LintFinding[],
): void {
  if (!isRecord(config)) return;
  if (!Array.isArray(config.packageRules)) return;

  config.packageRules.forEach((entry, i) => {
    if (!isRecord(entry)) return;
    const keys = Object.keys(entry);
    const selectors: string[] = [];
    let actionCount = 0;
    for (const key of keys) {
      // Same rule as Renovate's own validator: anything that is neither a selector
      // nor `description` (metadata) is an action.
      if (isSelectorKey(key)) {
        selectors.push(key);
      } else if (key !== "description") {
        actionCount += 1;
      }
    }
    if (selectors.length >= 1 && actionCount === 0) {
      findings.push({
        ruleId: "package-rule-without-action",
        severity: "warn",
        path: `packageRules[${i}]`,
        value: selectors.join(", "),
        message:
          `packageRules[${i}] has selector(s) (${selectors.join(", ")}) but no action keys, so Renovate will match deps and do nothing with them. ` +
          "Add at least one action key (e.g. `enabled`, `groupName`, `automerge`, `addLabels`, `prPriority`, `schedule`, `allowedVersions`, …) " +
          "or remove the entry if it isn't needed. Note: `description` is metadata, and `matchUpdateTypes` / `paths` are selectors — none of them count as actions.",
      });
    }
  });
}

function checkContradictoryDisabled(
  config: unknown,
  findings: LintFinding[],
): void {
  if (!isRecord(config)) return;
  if (config.enabled !== false) return;
  if (!Array.isArray(config.packageRules)) return;

  config.packageRules.forEach((entry, i) => {
    if (!isRecord(entry)) return;
    if (entry.enabled !== true) return;
    findings.push({
      ruleId: "contradictory-disabled-with-package-rules",
      severity: "error",
      path: `packageRules[${i}].enabled`,
      value: "true",
      message: `Root config has \`enabled: false\`, but \`packageRules[${i}].enabled: true\` tries to re-enable a subset. Renovate does NOT re-enable specific deps from packageRules when the root is disabled — the whole repo stays off. Either remove root \`enabled: false\` and disable deps individually, or remove the packageRule's \`enabled: true\`.`,
      suggestion:
        "Remove root `enabled: false`, OR remove this packageRule's `enabled: true`.",
    });
  });
}

function makeAutomergeFinding(path: string): LintFinding {
  return {
    ruleId: "automerge-without-automerge-type",
    severity: "warn",
    path,
    value: "true",
    message:
      "`automerge: true` is set without `automergeType`. Renovate defaults to `pr` automerge here; set `automergeType` explicitly to `\"pr\"`, `\"branch\"`, or `\"platform\"` to avoid surprises when the default changes.",
    suggestion: 'automergeType: "pr"',
  };
}

function checkAutomergeWithoutType(config: unknown, findings: LintFinding[]): void {
  if (!isRecord(config)) return;

  if (config.automerge === true && !("automergeType" in config)) {
    findings.push(makeAutomergeFinding("automerge"));
  }

  const pkgRules = config.packageRules;
  if (Array.isArray(pkgRules)) {
    pkgRules.forEach((entry, i) => {
      if (!isRecord(entry)) return;
      if (entry.automerge === true && !("automergeType" in entry)) {
        findings.push(makeAutomergeFinding(`packageRules[${i}].automerge`));
      }
    });
  }
}

function checkAutomergeIncludesMajor(
  config: unknown,
  findings: LintFinding[],
): void {
  if (!isRecord(config)) return;
  const pkgRules = config.packageRules;
  if (!Array.isArray(pkgRules)) return;

  // Renovate applies packageRules in order and a later match overrides an
  // earlier one, so only a `matchUpdateTypes` including "major" + `automerge:
  // false` guard AFTER an offending entry protects it; an earlier guard is
  // itself overridden.
  // ponytail: an entry counts as guarded by any later guard, without checking
  // that the guard's selectors actually cover the same deps as the offending
  // entry. Ceiling: a guard scoped to a different dep subset silently
  // suppresses findings for unrelated earlier entries. Upgrade path: track
  // selector overlap per-entry if false negatives show up in practice.
  const lastGuardIndex = pkgRules.findLastIndex(
    (entry) =>
      isRecord(entry) &&
      entry.automerge === false &&
      Array.isArray(entry.matchUpdateTypes) &&
      entry.matchUpdateTypes.includes("major"),
  );

  pkgRules.forEach((entry, i) => {
    if (i < lastGuardIndex) return;
    if (!isRecord(entry)) return;
    if (entry.automerge !== true) return;
    const updateTypes = entry.matchUpdateTypes;
    const includesMajor =
      updateTypes === undefined ||
      (Array.isArray(updateTypes) && updateTypes.includes("major"));
    if (!includesMajor) return;
    findings.push({
      ruleId: "automerge-includes-major",
      severity: "warn",
      path: `packageRules[${i}].automerge`,
      value: "true",
      message:
        `packageRules[${i}] has automerge: true with matchUpdateTypes ${
          updateTypes === undefined ? "absent" : 'including "major"'
        }, so major version bumps will be merged automatically without review.`,
      suggestion:
        'Add "matchUpdateTypes": ["minor", "patch"] (or "pin" / "digest") to this rule, ' +
        'or add a later rule with matchUpdateTypes: ["major"] and automerge: false.',
    });
  });
}

function selectorSignature(entry: Record<string, unknown>): string | null {
  const keys = Object.keys(entry).filter(isSelectorKey).sort();
  if (keys.length === 0) return null;
  const normalized: Record<string, unknown> = {};
  for (const key of keys) {
    normalized[key] = normalizeSelectorValue(entry[key]);
  }
  return JSON.stringify(normalized);
}

function normalizeSelectorValue(v: unknown): unknown {
  if (Array.isArray(v)) {
    return v
      .map(normalizeSelectorValue)
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return v;
}

function checkDuplicatePackageRuleMatchers(
  config: unknown,
  findings: LintFinding[],
): void {
  if (!isRecord(config)) return;
  const pkgRules = config.packageRules;
  if (!Array.isArray(pkgRules)) return;

  const signatures: (string | null)[] = pkgRules.map((entry) =>
    isRecord(entry) ? selectorSignature(entry) : null,
  );

  for (let i = 0; i < signatures.length; i++) {
    if (signatures[i] === null) continue;
    for (let j = i + 1; j < signatures.length; j++) {
      if (signatures[j] === null || signatures[j] !== signatures[i]) continue;
      findings.push({
        ruleId: "duplicate-package-rule-matchers",
        severity: "warn",
        path: `packageRules[${j}]`,
        value: `packageRules[${i}]`,
        message:
          `packageRules[${j}] has the same selector(s) as packageRules[${i}]. ` +
          "Renovate applies both, and packageRules[" +
          j +
          "]'s action keys silently override packageRules[" +
          i +
          "]'s where they overlap.",
        suggestion: `Merge packageRules[${i}] and packageRules[${j}] into one rule.`,
      });
    }
  }
}

// First `schedule` entry (anywhere in the tree, same reach as `invalid-schedule`)
// that actually restricts timing, as [path, value].
function findRestrictingSchedule(node: unknown, pathStr: string): [string, string] | null {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const hit = findRestrictingSchedule(node[i], `${pathStr}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (!isRecord(node)) return null;
  for (const [key, value] of Object.entries(node)) {
    const childPath = pathStr ? `${pathStr}.${key}` : key;
    if (SCHEDULE_KEYS.has(key)) {
      if (typeof value === "string" && !SCHEDULE_ANY_TIME.has(value)) {
        return [childPath, value];
      }
      if (Array.isArray(value)) {
        const i = value.findIndex(
          (v) => typeof v === "string" && !SCHEDULE_ANY_TIME.has(v),
        );
        if (i !== -1) return [`${childPath}[${i}]`, value[i] as string];
      }
      continue;
    }
    const hit = findRestrictingSchedule(value, childPath);
    if (hit) return hit;
  }
  return null;
}

function checkScheduleWithoutTimezone(config: unknown, findings: LintFinding[]): void {
  if (!isRecord(config) || config.timezone) return;
  const hit = findRestrictingSchedule(config, "");
  if (!hit) return;
  const [path, value] = hit;
  // One finding per config: the fix (a root `timezone`) is the same for all.
  findings.push({
    ruleId: "schedule-without-timezone",
    severity: "warn",
    path,
    value,
    message:
      `${path} sets a schedule but the root config has no \`timezone\`, so Renovate evaluates every schedule in UTC. ` +
      "Ignore this if an extended preset sets the timezone.",
    suggestion: 'Set a top-level "timezone" to an IANA name, e.g. "Europe/Berlin".',
  });
}

function checkPackageRuleLabelsOverrides(config: unknown, findings: LintFinding[]): void {
  if (!isRecord(config)) return;
  if (!Array.isArray(config.labels) || config.labels.length === 0) return;
  if (!Array.isArray(config.packageRules)) return;
  config.packageRules.forEach((entry, i) => {
    if (!isRecord(entry) || !("labels" in entry)) return;
    findings.push({
      ruleId: "package-rule-labels-overrides",
      severity: "warn",
      path: `packageRules[${i}].labels`,
      value: JSON.stringify(entry.labels),
      message:
        `packageRules[${i}].labels replaces the root labels (${JSON.stringify(config.labels)}) for matched deps instead of adding to them.`,
      suggestion: `Use addLabels in packageRules[${i}] to append to the root labels.`,
    });
  });
}

// Since Renovate 42 `minimumReleaseAgeBehaviour` defaults to "timestamp-required":
// a release without a `releaseTimestamp` can never satisfy `minimumReleaseAge`
// and stays pending (filterInternalChecks / checkMinimumReleaseAge). Only
// literal ids in `matchDatasources` are checked, and only datasources that
// never report timestamps (partial-support ones like docker are not listed).
// Offline like the other rules: a `minimumReleaseAgeBehaviour` set by a preset
// at the root is invisible here, as is one under an `updateType` block.
function checkReleaseAgeWithoutTimestamp(config: unknown, findings: LintFinding[]): void {
  if (!isRecord(config) || !Array.isArray(config.packageRules)) return;
  config.packageRules.forEach((entry, i) => {
    if (!isRecord(entry)) return;
    const age = entry.minimumReleaseAge;
    if (typeof age !== "string" || age === "") return;
    const behaviour = entry.minimumReleaseAgeBehaviour ?? config.minimumReleaseAgeBehaviour;
    if (behaviour === "timestamp-optional") return;
    const ids = entry.matchDatasources;
    if (!Array.isArray(ids)) return;
    const offending = ids.filter(
      (id): id is string => typeof id === "string" && NO_TIMESTAMP_DATASOURCES.has(id),
    );
    if (offending.length === 0) return;
    const list = offending.map((id) => `'${id}'`).join(", ");
    findings.push({
      ruleId: "release-age-without-timestamp",
      severity: "warn",
      path: `packageRules[${i}].minimumReleaseAge`,
      value: age,
      message:
        `packageRules[${i}] sets minimumReleaseAge for ${list}, which reports no release timestamp. ` +
        `With minimumReleaseAgeBehaviour "timestamp-required" (the default since Renovate 42) the update has no releaseTimestamp to compare, so it stays pending and never passes the age check. ` +
        `This lint does not expand presets, so a value a preset sets at the root is not seen. ` +
        `See https://docs.renovatebot.com/key-concepts/minimum-release-age/.`,
      suggestion:
        `Set minimumReleaseAgeBehaviour: "timestamp-optional" on packageRules[${i}], or drop minimumReleaseAge for these datasources.`,
    });
  });
}

const HOST_RULE_SECRET_FIELDS = ["token", "password"] as const;

function checkHostRuleInlineSecret(
  config: unknown,
  findings: LintFinding[],
): void {
  if (!isRecord(config)) return;
  const hostRules = config.hostRules;
  if (!Array.isArray(hostRules)) return;

  hostRules.forEach((entry, i) => {
    if (!isRecord(entry)) return;
    for (const field of HOST_RULE_SECRET_FIELDS) {
      const value = entry[field];
      if (typeof value !== "string" || value.length === 0) continue;
      if (value.includes("{{")) continue;
      findings.push({
        ruleId: "host-rule-inline-secret",
        severity: "warn",
        path: `hostRules[${i}].${field}`,
        value: field,
        message:
          `hostRules[${i}].${field} is an inline secret. Repo config is committed and ` +
          "readable by everyone with access to the repo.",
        suggestion:
          `Move the value into hostRules[${i}].encrypted, use a template like ` +
          '"{{ secrets.NAME }}", or keep it in the self-hosted/global config instead.',
      });
    }
  });
}

function makeDeprecatedKeyFinding(
  { oldKey, newKey, mergedInto }: DeprecatedKeyEntry,
  path: string,
): LintFinding {
  if (mergedInto !== undefined) {
    return {
      ruleId: "deprecated-key",
      severity: "warn",
      path,
      value: oldKey,
      message: `Key '${oldKey}' is deprecated; Renovate folds its values into '${mergedInto}' as rewritten patterns (\`!name\` for exclusions, \`/re/\` for patterns, \`prefix{/,}**\` for prefixes). Run migrate_config to auto-apply.`,
      suggestion: mergedInto,
    };
  }
  // Plain renames carry the replacement; custom migrations (value coercions,
  // structural rewrites) only tell us the key is deprecated.
  if (newKey === undefined) {
    return {
      ruleId: "deprecated-key",
      severity: "warn",
      path,
      value: oldKey,
      message: `Key '${oldKey}' is deprecated; Renovate migrates it automatically — run migrate_config to see the replacement.`,
    };
  }
  return {
    ruleId: "deprecated-key",
    severity: "warn",
    path,
    value: oldKey,
    message: newKey.includes(".")
      ? `Key '${oldKey}' is deprecated; Renovate moves it to '${newKey}'. Run migrate_config to auto-apply, or move it manually.`
      : `Key '${oldKey}' is deprecated; Renovate renames it to '${newKey}'. Run migrate_config to auto-apply, or rename manually.`,
    suggestion: newKey,
  };
}

function checkDeprecatedKeys(config: unknown, findings: LintFinding[]): void {
  if (!isRecord(config)) return;

  for (const key of Object.keys(config)) {
    const entry = DEPRECATED_KEY_LOOKUP.get(key);
    if (entry) findings.push(makeDeprecatedKeyFinding(entry, key));
  }
  checkNestedDeprecatedKeys(config, "", findings);

  // ponytail: Renovate's only value-shape deprecation on a kept key; hand-checked
  // here because the migrations snapshot is key-based. Mirrors toObject() in
  // DependencyDashboardMigration (booleans and the strings "true"/"false").
  const dashboard = config["dependencyDashboard"];
  if (typeof dashboard === "boolean" || dashboard === "true" || dashboard === "false") {
    const enabled = dashboard === true || dashboard === "true";
    findings.push({
      ruleId: "deprecated-key",
      severity: "warn",
      path: "dependencyDashboard",
      value: "dependencyDashboard",
      message: `A non-object 'dependencyDashboard' is deprecated; Renovate migrates it to { "enabled": ${enabled} }. Run migrate_config to auto-apply.`,
      suggestion: "dependencyDashboard.enabled",
    });
  }

  for (const container of DEPRECATED_KEY_CONTAINERS) {
    const arr = (config as Record<string, unknown>)[container];
    if (!Array.isArray(arr)) continue;
    arr.forEach((item, i) => {
      if (!isRecord(item)) return;
      for (const key of Object.keys(item)) {
        const entry =
          (container === "packageRules" ? DEPRECATED_RULE_KEY_LOOKUP.get(key) : undefined) ??
          DEPRECATED_KEY_LOOKUP.get(key);
        if (entry) {
          findings.push(makeDeprecatedKeyFinding(entry, `${container}[${i}].${key}`));
        }
      }
      checkNestedDeprecatedKeys(item, `${container}[${i}].`, findings);
    });
  }
}

// Mirrors Renovate's repo-config validation: a global-only option in a
// repository config is reported and not applied. Renovate exempts credentials
// inside hostRules (`isFalseGlobal`) and, in an organization's inherited
// config, options flagged `inheritConfigSupport`; the linter can't tell an
// inherited config from a repo config, so those get a note instead.
const HOST_RULE_CREDENTIALS = new Set<string>(["token", "username", "password"]);

function isGlobalOnly(key: string): boolean {
  return Object.hasOwn(OPTIONS, key) && OPTIONS[key]!.globalOnly === true;
}

function makeGlobalOnlyFinding(key: string, path: string): LintFinding {
  const inherit = OPTIONS[key]!.inheritConfigSupport
    ? ` It is allowed in an organization's inherited config (\`inheritConfigFileName\`); ignore this finding there.`
    : "";
  return {
    ruleId: "global-only-option",
    severity: "warn",
    path,
    value: key,
    message:
      `'${key}' is a global-only option: Renovate's validator rejects it in a repository config; Renovate reads it from the self-hosted configuration.` +
      inherit,
    suggestion: "Move it to the self-hosted (global) configuration, or remove it.",
  };
}

function checkGlobalOnlyOptions(config: unknown, findings: LintFinding[]): void {
  if (!isRecord(config)) return;
  for (const key of Object.keys(config)) {
    if (isGlobalOnly(key)) findings.push(makeGlobalOnlyFinding(key, key));
  }
  for (const container of DEPRECATED_KEY_CONTAINERS) {
    const arr = config[container];
    if (!Array.isArray(arr)) continue;
    arr.forEach((item, i) => {
      if (!isRecord(item)) return;
      for (const key of Object.keys(item)) {
        if (container === "hostRules" && HOST_RULE_CREDENTIALS.has(key)) continue;
        if (isGlobalOnly(key)) findings.push(makeGlobalOnlyFinding(key, `${container}[${i}].${key}`));
      }
    });
  }
}

function walk(
  node: unknown,
  pathStr: string,
  findings: LintFinding[],
  targets: LintTargets,
): void {
  if (Array.isArray(node)) {
    node.forEach((item, i) => walk(item, `${pathStr}[${i}]`, findings, targets));
    return;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      const childPath = pathStr ? `${pathStr}.${key}` : key;
      if (REGEX_AWARE_FIELDS.has(key)) {
        if (Array.isArray(value)) {
          value.forEach((entry, i) => {
            if (typeof entry === "string") {
              checkPattern(entry, `${childPath}[${i}]`, findings, targets);
            }
          });
        } else if (typeof value === "string") {
          checkPattern(value, childPath, findings, targets);
        }
      } else if (key === "extends" && Array.isArray(value) && value.length === 0) {
        findings.push({
          ruleId: "empty-extends",
          severity: "warn",
          path: childPath,
          value: "[]",
          message:
            "`extends: []` is empty. Renovate will inherit no presets here, which is almost always a paste error. Either populate the array (e.g. `[\"config:recommended\"]`) or remove the key entirely.",
        });
      } else if (SCHEDULE_KEYS.has(key)) {
        if (typeof value === "string") {
          checkSchedule(value, childPath, findings, targets);
        } else if (Array.isArray(value)) {
          value.forEach((entry, i) => {
            if (typeof entry === "string") {
              checkSchedule(entry, `${childPath}[${i}]`, findings, targets);
            }
          });
        }
      } else if (key === "matchDatasources") {
        if (Array.isArray(value)) {
          value.forEach((entry, i) => {
            if (typeof entry === "string") {
              checkDatasource(entry, `${childPath}[${i}]`, findings);
            }
          });
        } else if (typeof value === "string") {
          checkDatasource(value, childPath, findings);
        }
      } else if (MANAGER_FIELDS.has(key)) {
        if (Array.isArray(value)) {
          value.forEach((entry, i) => {
            if (typeof entry === "string") {
              checkManager(entry, `${childPath}[${i}]`, findings);
            }
          });
        } else if (typeof value === "string") {
          checkManager(value, childPath, findings);
        }
      } else {
        walk(value, childPath, findings, targets);
      }
    }
  }
}

function checkPattern(
  raw: string,
  path: string,
  findings: LintFinding[],
  targets: LintTargets,
): void {
  // `!` is Renovate's exclusion prefix; strip it before checking regex wrapping.
  const stripped = raw.startsWith("!") ? raw.slice(1) : raw;

  // Too short to meaningfully be a /…/ regex or trigger a metachar rule.
  if (stripped.length < 2) return;

  const startsSlash = stripped.startsWith("/");
  // `/…/i` is a regex too (Renovate's `isRegexMatch` accepts the `i` flag).
  const endsSlash = stripped.endsWith("/") || (startsSlash && stripped.endsWith("/i"));

  if (startsSlash !== endsSlash) {
    findings.push({
      ruleId: "dead-regex-missing-slash",
      severity: "error",
      path,
      value: raw,
      message: startsSlash
        ? "Value starts with '/' but does not end with '/'. Renovate will treat this as an exact-match string, not a regex. Add the trailing '/' if a regex match was intended, otherwise remove the leading '/'."
        : "Value ends with '/' but does not start with '/'. Renovate will treat this as an exact-match string, not a regex. Add the leading '/' if a regex match was intended, otherwise remove the trailing '/'.",
    });
    return;
  }

  // Well-formed wrapper: the body is compiled by the Renovate-backed pass.
  if (startsSlash && endsSlash) {
    targets.patterns.push({ path, value: raw });
    return;
  }

  if (hasStrongRegexSignal(stripped)) {
    findings.push({
      ruleId: "unwrapped-regex",
      severity: "warn",
      path,
      value: raw,
      message: `Value contains regex metacharacters but is not wrapped in '/…/', so Renovate matches it as a glob, version range or exact string, not a regex. Wrap it as '/${stripped}/' (or '!/${stripped}/' to negate) if a regex match was intended.`,
    });
  }
}

function checkSchedule(
  value: string,
  path: string,
  findings: LintFinding[],
  targets: LintTargets,
): void {
  if (!SCHEDULE_ANY_TIME.has(value)) targets.schedules.push({ path, value });
  if (isPlausiblySchedule(value)) return;
  findings.push(makeScheduleFinding(value, path));
}

function makeScheduleFinding(value: string, path: string, renovateError?: string): LintFinding {
  return {
    ruleId: "invalid-schedule",
    severity: "error",
    path,
    value,
    message:
      (renovateError
        ? `'${value}' is not a valid Renovate schedule (${renovateError}). Schedules must be either `
        : `'${value}' is not a recognizable Renovate schedule. Schedules must be either `) +
      "later-text (e.g. `\"before 5am every weekday\"`, `\"every weekend\"`) or cron with " +
      "a `*` minutes field (e.g. `\"* 0-3 * * *\"`); Renovate explicitly rejects cron with " +
      "a non-`*` minutes field. Renovate silently falls back to \"at any time\" when " +
      "parsing fails, so this footgun goes undetected at runtime. Check " +
      "https://docs.renovatebot.com/configuration-options/#schedule or use a `schedule:*` " +
      "preset such as `schedule:earlyMondays`.",
  };
}

// Renovate evaluates matchManagers and matchDatasources with
// matchRegexOrGlobList: `/…/` (optionally `/…/i`) is a regex and anything with
// glob metachars is a glob — neither is a literal id to check against a list.
// Deliberately permissive: a typo that happens to contain a glob char (e.g.
// `docker[`) is skipped rather than risk an error-severity finding on a valid glob.
function isRegexOrGlobEntry(name: string): boolean {
  return /^\/.+\/i?$/.test(name) || /[*?[\]{}]/.test(name);
}

function checkManager(raw: string, path: string, findings: LintFinding[]): void {
  // `!` is Renovate's negation prefix for every matchRegexOrGlobList field.
  const name = raw.startsWith("!") ? raw.slice(1) : raw;
  if (VALID_MANAGER_NAMES.has(name) || isRegexOrGlobEntry(name)) return;

  const suggestion = nearestName(name, VALID_MANAGER_NAMES);
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : "";
  const finding: LintFinding = {
    ruleId: "matchManagers-unknown-name",
    severity: "error",
    path,
    value: raw,
    message: `'${name}' is not a known Renovate manager. Renovate will silently apply this rule to zero packages.${hint}`,
  };
  if (suggestion) finding.suggestion = suggestion;
  findings.push(finding);
}

function checkDatasourceTemplates(config: unknown, findings: LintFinding[]): void {
  if (!isRecord(config) || !Array.isArray(config.customManagers)) return;
  config.customManagers.forEach((entry, i) => {
    if (!isRecord(entry)) return;
    const tpl = entry.datasourceTemplate;
    // A templated value is resolved per match; only a literal id can be checked.
    // A literal template is an id, never a pattern, so no `!` / regex / glob leniency.
    if (typeof tpl !== "string" || tpl.includes("{{")) return;
    checkDatasource(tpl, `customManagers[${i}].datasourceTemplate`, findings, false);
  });
}

function checkDatasource(
  raw: string,
  path: string,
  findings: LintFinding[],
  isPattern = true,
): void {
  // Renovate matches `matchDatasources` via matchRegexOrGlobList: `!` negates,
  // `/…/` is a regex and anything with glob metachars is a glob — none of those
  // are literal ids. `custom.<name>` routes to the user's customDatasources.
  const name = isPattern && raw.startsWith("!") ? raw.slice(1) : raw;
  if (
    VALID_DATASOURCES.has(name) ||
    name.startsWith("custom.") ||
    (isPattern && isRegexOrGlobEntry(name))
  ) {
    return;
  }

  const suggestion = nearestName(name, VALID_DATASOURCES);
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : "";
  const finding: LintFinding = {
    ruleId: "matchDatasources-unknown-name",
    severity: "error",
    path,
    value: raw,
    message: `'${name}' is not a known Renovate datasource. Renovate does not validate datasource ids, so this silently matches (or looks up) nothing.${hint}`,
  };
  if (suggestion) finding.suggestion = suggestion;
  findings.push(finding);
}

function nearestName(name: string, candidates: Iterable<string>): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const d = damerauLevenshtein(name, candidate);
    if (d < bestDistance) {
      bestDistance = d;
      best = candidate;
    }
  }
  // Tolerate up to ~30 % of the typed length (min 2) — keeps "nmp" → "npm"
  // but avoids suggesting an unrelated name for something wildly off.
  const threshold = Math.max(2, Math.floor(name.length * 0.3));
  return bestDistance <= threshold ? best : null;
}

// Optimal String Alignment distance: like Levenshtein but counts a single
// adjacent-character transposition (e.g. "nmp" ↔ "npm") as one edit instead
// of two — important for catching common keystroke typos.
function damerauLevenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const m = a.length;
  const n = b.length;
  const d: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i]![0] = i;
  for (let j = 0; j <= n; j++) d[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      d[i]![j] = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        a.charCodeAt(i - 1) === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === b.charCodeAt(j - 1)
      ) {
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
      }
    }
  }
  return d[m]![n]!;
}

function hasStrongRegexSignal(s: string): boolean {
  return (
    /\\[dwsbDWSB]/.test(s) ||
    /\.[+*?]/.test(s) ||
    /\\\./.test(s) ||
    /\(\?[:!=<]/.test(s) ||
    // `]+` and `]{n}` are regex quantifiers on a class; `]*` / `]?` are valid globs and `]+(` is an extglob.
    /\](?:\+(?!\()|\{\d+(?:,\d*)?\})/.test(s)
  );
}
