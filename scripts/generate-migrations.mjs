#!/usr/bin/env node
/**
 * Snapshot Renovate's deprecated config keys into
 * src/data/migrations.generated.ts.
 *
 * The resulting file is committed to git. Runtime code in src/ never imports
 * the renovate package from the main process; the build-time scripts under
 * scripts/ may. Regenerate after bumping the `renovate` dependency.
 *
 * Sources of truth, both static members of `MigrationsService`:
 *   - `renamedProperties` — `Map<oldKey, newKey>` of plain renames; emitted
 *     with `newKey`.
 *   - `customMigrations` — the class list of value coercions and structural
 *     rewrites. Each is instantiated with empty configs and emitted (without
 *     `newKey`) when it is flagged `deprecated` and its `propertyName` is a
 *     string (two migrations match a RegExp of keys and are skipped).
 * Plus the flat Dependency Dashboard options (`dependencyDashboardTitle`, …),
 * emitted with their `dependencyDashboard.<field>` target. Rename chains are
 * followed to the final key.
 *
 * A second list, `DEPRECATED_PACKAGE_RULE_KEYS`, holds the matcher keys that
 * `PackageRulesMigration` rewrites inside each `packageRules` entry (renames
 * such as `paths` → `matchFileNames`, and folds such as `excludePackageNames`
 * → `!name` in `matchPackageNames`). That migration is keyed on
 * `packageRules` itself and not flagged `deprecated`, so the first list never
 * sees them. They are found by probing: every candidate key is run through
 * `MigrationsService.run({ packageRules: [{ [key]: ["x"] }] })` and kept when
 * it disappears. Candidates are every option name plus every identifier-like
 * string literal in the migration's own source, so a future deprecation is
 * picked up on regeneration without editing this script.
 * A third list, `DEPRECATED_NESTED_KEYS`, holds keys Renovate rewrites inside
 * an object-valued option (such as `toolSettings`), which neither list above
 * sees. They are found the same way: every candidate key is placed inside
 * every object option and kept when the migration takes it out. Candidates
 * are every option name plus every identifier-like string literal in the
 * custom migrations' sources.
 * lint_config flags every entry; migrate_config shows the replacement.
 */
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  generatedHeader,
  refuseIfSymlink,
  renovateVersion,
  snapshotPath,
  writeGenerated,
} from "./_lib.mjs";

const OUT_PATH = snapshotPath("migrations.generated.ts");
await refuseIfSymlink(OUT_PATH);

const { MigrationsService } = await import(
  "renovate/dist/config/migrations/migrations-service.js"
);

const byOldKey = new Map(
  [...MigrationsService.renamedProperties.entries()].map(([oldKey, newKey]) => [
    oldKey,
    { oldKey, newKey },
  ]),
);
for (const CustomMigration of MigrationsService.customMigrations) {
  const migration = new CustomMigration({}, {});
  if (migration.deprecated !== true || typeof migration.propertyName !== "string") continue;
  if (!byOldKey.has(migration.propertyName)) {
    byOldKey.set(migration.propertyName, { oldKey: migration.propertyName });
  }
}
// `DependencyDashboardMigration` matches a RegExp and isn't flagged
// `deprecated` (it keeps `dependencyDashboard` itself), but it moves each flat
// option into a field of the `dependencyDashboard` object. Its exported map
// names them; a missing export fails the generator instead of dropping them.
const { flatDependencyDashboardOptions } = await import(
  "renovate/dist/config/migrations/custom/dependency-dashboard-migration.js"
);
if (!flatDependencyDashboardOptions) {
  throw new Error("renovate no longer exports flatDependencyDashboardOptions");
}
for (const [oldKey, { field }] of Object.entries(flatDependencyDashboardOptions)) {
  byOldKey.set(oldKey, { oldKey, newKey: `dependencyDashboard.${field}` });
}
// packageRules-level matcher keys, by probing (see header).
const PACKAGE_RULES_MIGRATION =
  "renovate/dist/config/migrations/custom/package-rules-migration.js";
const { renameMap } = await import(PACKAGE_RULES_MIGRATION);
if (!renameMap) throw new Error("renovate no longer exports renameMap from package-rules-migration");
const { getOptions } = await import("renovate/dist/config/options/index.js");
const migrationSource = await readFile(
  createRequire(import.meta.url).resolve(PACKAGE_RULES_MIGRATION),
  "utf8",
);
const candidates = new Set([
  ...getOptions().map((o) => o.name),
  ...Object.keys(renameMap),
  ...Object.values(renameMap),
  ...[...migrationSource.matchAll(/["']([a-z][A-Za-z]+)["']/g)].map((m) => m[1]),
]);
const PROBE_VALUE = ["x"];
const ruleKeys = new Map();
for (const key of [...candidates].sort()) {
  let rule;
  try {
    rule = MigrationsService.run({ packageRules: [{ [key]: PROBE_VALUE }] }).packageRules?.[0];
  } catch {
    continue;
  }
  if (!rule || typeof rule !== "object" || key in rule) continue;
  const added = Object.keys(rule);
  if (added.length !== 1) {
    throw new Error(`packageRules probe for ${key} produced ${JSON.stringify(rule)}`);
  }
  const [target] = added;
  // Same value under a new key is a rename; anything else (`!x`, `/x/`,
  // `x{/,}**`) is a fold into the target matcher.
  ruleKeys.set(
    key,
    isDeepStrictEqual(rule[target], PROBE_VALUE)
      ? { oldKey: key, newKey: target }
      : { oldKey: key, mergedInto: target },
  );
}
if (!ruleKeys.has("matchPackagePatterns") || !ruleKeys.has("paths")) {
  throw new Error("packageRules probe found no matcher deprecations; did the migration move?");
}

// Keys inside object-valued options, by probing (see header). A migration
// may check the value's type, so each key is tried with a few shapes.
const customDir = path.dirname(createRequire(import.meta.url).resolve(PACKAGE_RULES_MIGRATION));
const customSources = await Promise.all(
  (await readdir(customDir))
    .filter((f) => f.endsWith(".js"))
    .map((f) => readFile(path.join(customDir, f), "utf8")),
);
const nestedCandidates = [
  ...new Set([
    ...getOptions().map((o) => o.name),
    ...customSources.flatMap((src) => [...src.matchAll(/["']([a-z][A-Za-z]+)["']/g)].map((m) => m[1])),
  ]),
].sort();
const objectOptions = getOptions()
  .filter((o) => o.type === "object")
  .map((o) => o.name)
  .sort();
const NESTED_PROBE_VALUES = [PROBE_VALUE, true, "x"];
const nestedEntries = [];
for (const parent of objectOptions) {
  for (const key of nestedCandidates) {
    for (const probe of NESTED_PROBE_VALUES) {
      let out;
      try {
        out = MigrationsService.run({ [parent]: { [key]: probe } })[parent];
      } catch {
        continue;
      }
      if (!out || typeof out !== "object" || Array.isArray(out)) continue;
      if (key in out) break; // kept as is: not deprecated
      const added = Object.keys(out);
      if (added.length > 1) {
        throw new Error(`${parent} probe for ${key} produced ${JSON.stringify(out)}`);
      }
      const [target] = added;
      nestedEntries.push(
        target !== undefined && isDeepStrictEqual(out[target], probe)
          ? { parent, oldKey: key, newKey: target }
          : { parent, oldKey: key },
      );
      break;
    }
  }
}

// Follow rename chains (masterIssueTitle → dependencyDashboardTitle →
// dependencyDashboard.title) so a finding never suggests another deprecated
// key. A chain ending in a custom migration keeps no `newKey`.
for (const entry of byOldKey.values()) {
  const seen = new Set([entry.oldKey]);
  while (entry.newKey !== undefined && byOldKey.has(entry.newKey) && !seen.has(entry.newKey)) {
    seen.add(entry.newKey);
    const next = byOldKey.get(entry.newKey).newKey;
    if (next === undefined) delete entry.newKey;
    else entry.newKey = next;
  }
  // A target that is itself a deprecated matcher (`excludedPackageNames` →
  // `excludePackageNames`, which Renovate folds into `matchPackageNames`)
  // would only trade one deprecated key for another; drop the suggestion.
  if (entry.newKey !== undefined && ruleKeys.has(entry.newKey)) delete entry.newKey;
}
const ruleEntries = [...ruleKeys.values()];
const entries = [...byOldKey.values()].sort((a, b) =>
  a.oldKey.localeCompare(b.oldKey),
);

const body = `
export const RENOVATE_VERSION = ${JSON.stringify(renovateVersion())};

export interface DeprecatedKeyEntry {
  /** Key as it appeared in old configs. */
  readonly oldKey: string;
  /** Current key that replaces it — plain renames only; custom migrations omit it. */
  readonly newKey?: string;
  /** packageRules only: matcher the values are folded into, rewritten (\`!x\`, \`/x/\`, \`x{/,}**\`). */
  readonly mergedInto?: string;
}

/**
 * Deprecated config keys. Sourced from Renovate's \`MigrationsService\`:
 * \`renamedProperties\` (plain renames, with \`newKey\`) plus every
 * \`customMigrations\` class flagged \`deprecated\` (value coercions such as
 * \`stabilityDays\` → \`minimumReleaseAge\`, structural rewrites such as
 * \`fileMatch\` → \`managerFilePatterns\`; no \`newKey\` — \`migrate_config\`
 * shows the replacement).
 */
export const DEPRECATED_KEYS: readonly DeprecatedKeyEntry[] = Object.freeze(${JSON.stringify(entries, null, 2)});

/**
 * Matcher keys Renovate's \`PackageRulesMigration\` rewrites inside each
 * \`packageRules\` entry, found by probing the migration: plain renames carry
 * \`newKey\`, folds into another matcher carry \`mergedInto\`.
 */
export const DEPRECATED_PACKAGE_RULE_KEYS: readonly DeprecatedKeyEntry[] = Object.freeze(${JSON.stringify(ruleEntries, null, 2)});

export interface DeprecatedNestedKeyEntry extends DeprecatedKeyEntry {
  /** Object-valued option the key sits in, e.g. \`toolSettings\`. */
  readonly parent: string;
}

/**
 * Keys Renovate's migrations rewrite inside an object-valued option, found by
 * probing every object option: plain renames carry \`newKey\` (the new key
 * inside the same \`parent\`), other rewrites omit it.
 */
export const DEPRECATED_NESTED_KEYS: readonly DeprecatedNestedKeyEntry[] = Object.freeze(${JSON.stringify(nestedEntries, null, 2)});
`;

await writeGenerated(
  OUT_PATH,
  generatedHeader("migrations") + body,
  `${entries.length} deprecated keys, ${ruleEntries.length} deprecated packageRules keys, ${nestedEntries.length} deprecated nested keys`,
);
