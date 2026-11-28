import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Worker } from "node:worker_threads";
import ignore, { type Ignore } from "ignore";
import { Minimatch } from "minimatch";

export interface CustomManager {
  customType: string;
  /** Renovate ≥ 44: globs or `/regex/` entries — see `matchFilePatterns`. */
  managerFilePatterns?: string[];
  /** Deprecated regex-only predecessor; converted to `/…/` entries with a warning. */
  fileMatch?: string[];
  matchStrings: string[];
  matchStringsStrategy?: string;
  // Required when customType === "jsonata"; undefined for the regex path.
  fileFormat?: StructuredFileFormat;
  // Template fields — Renovate has a fixed list. Unknown keys are ignored.
  depNameTemplate?: string;
  packageNameTemplate?: string;
  currentValueTemplate?: string;
  currentDigestTemplate?: string;
  datasourceTemplate?: string;
  versioningTemplate?: string;
  registryUrlTemplate?: string;
  depTypeTemplate?: string;
  extractVersionTemplate?: string;
  autoReplaceStringTemplate?: string;
}

export interface PreviewHit {
  file: string;
  matchStringIndex: number;
  line: number;
  match: string;
  groups: Record<string, string>;
}

export interface ExtractedDep {
  file: string;
  line: number;
  depName?: string;
  packageName?: string;
  currentValue?: string;
  currentDigest?: string;
  datasource?: string;
  versioning?: string;
  registryUrl?: string;
  depType?: string;
  extractVersion?: string;
  autoReplaceString?: string;
}

export interface PreviewOptions {
  maxFilesWalked?: number;
  maxFilesMatched?: number;
  maxHitsPerFile?: number;
  matchTimeoutMs?: number;
  maxFileBytes?: number;
}

export interface PreviewResult {
  filesWalked: number;
  filesMatched: string[];
  hits: PreviewHit[];
  extractedDeps: ExtractedDep[];
  warnings: string[];
}

export type StructuredFileFormat = "json" | "yaml" | "toml";
export type ParseStructuredResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

/**
 * Parse `content` according to `fileFormat`. YAML / TOML parsers are lazy-
 * imported on first use of the matching format so sessions that never preview
 * a JSONata-customType manager pay zero load cost. Failures (parser throws,
 * unsupported format) are converted to `{ ok: false, error }` — no exceptions
 * leak.
 */
export async function parseStructured(
  content: string,
  fileFormat: StructuredFileFormat,
): Promise<ParseStructuredResult> {
  try {
    if (fileFormat === "json") {
      return { ok: true, value: JSON.parse(content) };
    }
    if (fileFormat === "yaml") {
      // Renovate's `parseYaml` hands JSONata the array of ALL documents, even
      // for a single-document file, and throws on the first document error.
      const { parseAllDocuments } = await import("yaml");
      const value = parseAllDocuments(content).map((doc) => {
        if (doc.errors.length) throw doc.errors[0];
        return doc.toJS({ maxAliasCount: 10_000 }) as unknown;
      });
      return { ok: true, value };
    }
    if (fileFormat === "toml") {
      const { parse } = await import("smol-toml");
      return { ok: true, value: parse(content) };
    }
    return { ok: false, error: `Unsupported fileFormat: ${fileFormat}` };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

const DEFAULT_MAX_FILES_WALKED = 2000;
const DEFAULT_MAX_FILES_MATCHED = 500;
const DEFAULT_MAX_HITS_PER_FILE = 100;
export const DEFAULT_MATCH_TIMEOUT_MS = 2000;
const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules"]);

const TEMPLATE_FIELD_MAP: Array<[keyof CustomManager, keyof ExtractedDep]> = [
  ["depNameTemplate", "depName"],
  ["packageNameTemplate", "packageName"],
  ["currentValueTemplate", "currentValue"],
  ["currentDigestTemplate", "currentDigest"],
  ["datasourceTemplate", "datasource"],
  ["versioningTemplate", "versioning"],
  ["registryUrlTemplate", "registryUrl"],
  ["depTypeTemplate", "depType"],
  ["extractVersionTemplate", "extractVersion"],
  ["autoReplaceStringTemplate", "autoReplaceString"],
];

export async function previewCustomManager(
  repoPath: string,
  manager: CustomManager,
  options: PreviewOptions = {},
): Promise<PreviewResult> {
  if (manager.customType === "jsonata") {
    return previewJsonataManager(repoPath, manager, options);
  }

  const result = emptyResult();
  const maxHitsPerFile = options.maxHitsPerFile ?? DEFAULT_MAX_HITS_PER_FILE;
  const matchTimeoutMs = options.matchTimeoutMs ?? DEFAULT_MATCH_TIMEOUT_MS;

  const strategy = resolveStrategy(manager.matchStringsStrategy, result.warnings);

  // Surface malformed user regexes eagerly, before we do any filesystem work.
  // The Worker path otherwise reports these as generic worker errors.
  manager = { ...manager, matchStrings: manager.matchStrings.map(normaliseInlineFlags) };
  for (const src of manager.matchStrings) validateRegex(src);

  for await (const { rel, content } of matchedFiles(repoPath, manager, options, result)) {
    const fileResult = await applyMatchStrings(
      rel,
      content,
      manager,
      strategy,
      matchTimeoutMs,
      maxHitsPerFile,
    );
    result.hits.push(...fileResult.hits);
    result.warnings.push(...fileResult.warnings);
    result.extractedDeps.push(...keepValidDeps(rel, fileResult.deps, result.warnings));
  }

  return result;
}

const isNonBlank = (v: unknown): boolean => typeof v === "string" && v.trim() !== "";

/** Port of Renovate's `isValidDependency` (manager/custom/utils.ts), as the missing-field list. */
export function missingFields(dep: Partial<ExtractedDep>): string[] {
  const missing: string[] = [];
  if (!isNonBlank(dep.depName) && !isNonBlank(dep.packageName)) missing.push("depName/packageName");
  if (!isNonBlank(dep.currentValue) && !isNonBlank(dep.currentDigest)) {
    missing.push("currentValue/currentDigest");
  }
  if (!isNonBlank(dep.datasource)) missing.push("datasource");
  return missing;
}

export function isValidDependency(dep: Partial<ExtractedDep>): boolean {
  return missingFields(dep).length === 0;
}

/** Drops deps Renovate would discard; one aggregated warning per file. */
function keepValidDeps(rel: string, deps: ExtractedDep[], warnings: string[]): ExtractedDep[] {
  const missing = new Set<string>();
  const kept = deps.filter((d) => {
    const m = missingFields(d);
    m.forEach((f) => missing.add(f));
    return m.length === 0;
  });
  const n = deps.length - kept.length;
  if (n > 0) {
    warnings.push(
      `${rel}: ${n} extracted dep(s) discarded — Renovate drops a dep without depName/packageName, currentValue/currentDigest, or datasource (missing: ${[...missing].join(", ")}).`,
    );
  }
  return kept;
}

function emptyResult(): PreviewResult {
  return { filesWalked: 0, filesMatched: [], hits: [], extractedDeps: [], warnings: [] };
}

const FILE_MATCH_DEPRECATION_WARNING =
  "fileMatch is deprecated in Renovate 44; use managerFilePatterns (each entry became /…/). Run migrate_config to convert the config.";

/**
 * Normalise the deprecated regex-only `fileMatch` into `managerFilePatterns`
 * exactly like Renovate's `FileMatchMigration`
 * (node_modules/renovate/dist/config/migrations/custom/file-match-migration.js):
 * `managerFilePatterns.concat(fileMatch.map((m) => `/${m}/`))`.
 */
function resolveFilePatterns(manager: CustomManager, warnings: string[]): string[] {
  const patterns = [...(manager.managerFilePatterns ?? [])];
  if (manager.fileMatch) {
    warnings.push(FILE_MATCH_DEPRECATION_WARNING);
    patterns.push(...manager.fileMatch.map((m) => `/${m}/`));
  }
  return patterns;
}

/**
 * Renovate's `isRegexMatch` / `parseRegexMatch`
 * (node_modules/renovate/dist/util/string-match.js): an entry is a regex only
 * when wrapped as `/…/` or `/…/i`, optionally prefixed with `!`. Anything else
 * is a glob.
 */
function parseRegexPattern(
  pattern: string,
): { source: string; flags: string; negated: boolean } | null {
  if (!/^!?\//.test(pattern) || !/\/i?$/.test(pattern)) return null;
  return {
    source: pattern.replace(/^!?\//, "").replace(/\/i?$/, ""),
    flags: pattern.endsWith("i") ? "i" : "",
    negated: pattern.startsWith("!"),
  };
}

/**
 * Renovate's extract phase (`getMatchingFiles` in
 * node_modules/renovate/dist/workers/repository/extract/file-match.js): every
 * entry is evaluated on its own with `matchRegexOrGlob` and the results are
 * unioned, so a path matches when ANY entry matches it. Per entry: `*`
 * matches everything; `/…/` or `/…/i` is a regex and runs in the worker under
 * the timeout budget, where `!/…/` matches the paths the regex does NOT match
 * (`getRegexPredicate`); anything else is a minimatch glob with
 * `{ dot: true, nocase: true }`, evaluated in-process (minimatch is not
 * pathological) with minimatch's own leading-`!` negation. A `!` entry
 * therefore ADDS its complement rather than excluding — Renovate's
 * `ignorePaths` is the exclusion mechanism. Walk order is preserved.
 */
export async function matchFilePatterns(
  allPaths: string[],
  patterns: string[],
  matchTimeoutMs: number,
  warnings: string[],
): Promise<string[]> {
  const matched = new Set<string>();
  for (let i = 0; i < patterns.length; i++) {
    const pattern = patterns[i]!;
    if (pattern === "*") {
      for (const p of allPaths) matched.add(p);
      continue;
    }
    const re = parseRegexPattern(pattern);
    if (re) {
      const res = await callWorker(
        { mode: "test", pattern: re.source, flags: re.flags, paths: allPaths },
        matchTimeoutMs,
      );
      if (res.timedOut) {
        warnings.push(
          `managerFilePatterns[${i}] ${pattern} exceeded ${matchTimeoutMs}ms and was aborted; no paths were matched by this pattern. Simplify the regex (e.g. avoid nested quantifiers like (a+)+) or raise matchTimeoutMs.`,
        );
        continue;
      }
      if (!res.ok) throw new Error(`Regex worker error: ${res.error}`);
      const hit = new Set(res.paths);
      for (const p of allPaths) if (hit.has(p) !== re.negated) matched.add(p);
    } else {
      const mm = new Minimatch(pattern, { dot: true, nocase: true });
      for (const p of allPaths) if (mm.match(p)) matched.add(p);
    }
  }
  return allPaths.filter((p) => matched.has(p));
}

/**
 * Walk the repo, apply `managerFilePatterns`, and cap the result set. Shared
 * by the regex and JSONata paths.
 */
async function collectMatchedFiles(
  repoPath: string,
  manager: CustomManager,
  options: PreviewOptions,
  warnings: string[],
): Promise<{ filesWalked: number; filesMatched: string[] }> {
  const maxFilesWalked = options.maxFilesWalked ?? DEFAULT_MAX_FILES_WALKED;
  const maxFilesMatched = options.maxFilesMatched ?? DEFAULT_MAX_FILES_MATCHED;
  const matchTimeoutMs = options.matchTimeoutMs ?? DEFAULT_MATCH_TIMEOUT_MS;

  const patterns = resolveFilePatterns(manager, warnings);
  // Surface malformed user regexes eagerly, before we do any filesystem work.
  // The Worker path otherwise reports these as generic worker errors, and
  // Renovate itself (`parseRegexMatch` returning null) would silently treat
  // the entry as a glob.
  patterns.forEach((p, i) => {
    const re = parseRegexPattern(p);
    if (!re) return;
    try {
      new RegExp(re.source, re.flags);
    } catch (err) {
      throw new Error(
        `Invalid regex in managerFilePatterns[${i}] /${re.source}/${re.flags}: ${(err as Error).message}. Renovate would silently fall back to treating this entry as a glob, which almost certainly matches nothing.`,
      );
    }
  });

  // Walk first, then run the patterns — regexes in a worker — so a
  // pathological pattern can't pin the event loop on the path-testing phase.
  const allPaths: string[] = [];
  for await (const rel of walk(repoPath)) {
    if (allPaths.length >= maxFilesWalked) {
      warnings.push(
        `Stopped walking the repo after ${maxFilesWalked} files; remaining files were never tested against managerFilePatterns. Add ignores (or a .gitignore) to prune irrelevant directories, or raise maxFilesWalked.`,
      );
      break;
    }
    allPaths.push(rel);
  }

  const allFilesMatched = await matchFilePatterns(allPaths, patterns, matchTimeoutMs, warnings);
  // Distinct from the walk cap: this caps the *result set*. A broad pattern
  // over a large repo can produce thousands of hits; truncate with a
  // dedicated warning so the user can tell which cap tripped.
  const filesMatched = allFilesMatched.slice(0, maxFilesMatched);
  if (allFilesMatched.length > maxFilesMatched) {
    warnings.push(
      `managerFilePatterns matched ${allFilesMatched.length} files; capped result set at maxFilesMatched=${maxFilesMatched}. Narrow managerFilePatterns to target the intended paths, or raise maxFilesMatched.`,
    );
  }
  return { filesWalked: allPaths.length, filesMatched };
}

/**
 * The per-file pipeline shared by the regex and JSONata paths: walk →
 * managerFilePatterns → caps (`collectMatchedFiles`), then stat / size cap /
 * read for each surviving file. `result.filesWalked` and `filesMatched` are
 * filled in before the first file is yielded; skipped files land in
 * `result.warnings`.
 */
async function* matchedFiles(
  repoPath: string,
  manager: CustomManager,
  options: PreviewOptions,
  result: PreviewResult,
): AsyncGenerator<{ rel: string; content: string }> {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const { filesWalked, filesMatched } = await collectMatchedFiles(
    repoPath,
    manager,
    options,
    result.warnings,
  );
  result.filesWalked = filesWalked;
  result.filesMatched = filesMatched;

  for (const rel of filesMatched) {
    const abs = path.join(repoPath, rel);
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch (err) {
      result.warnings.push(`Could not stat ${rel}: ${(err as Error).message}`);
      continue;
    }
    if (stat.size > maxFileBytes) {
      result.warnings.push(
        `${rel}: skipped, ${stat.size} bytes exceeds maxFileBytes=${maxFileBytes}. Tighten managerFilePatterns to exclude it, or raise maxFileBytes.`,
      );
      continue;
    }
    let content: string;
    try {
      content = await fs.readFile(abs, "utf8");
    } catch (err) {
      result.warnings.push(`Could not read ${rel}: ${(err as Error).message}`);
      continue;
    }
    yield { rel, content };
  }
}

/**
 * JSONata customType branch. Shares the regex path's per-file pipeline
 * (`matchedFiles`); differs only in what runs per matched file: structured-format parse
 * via `parseStructured()`, then per-expression JSONata evaluation in the
 * worker via `runEvaluateJsonataInWorker()`. Output-shape normalization
 * mirrors Renovate's `QueryResultZod` (see `normalizeJsonataResult`).
 */
async function previewJsonataManager(
  repoPath: string,
  manager: CustomManager,
  options: PreviewOptions,
): Promise<PreviewResult> {
  const result = emptyResult();
  const matchTimeoutMs = options.matchTimeoutMs ?? DEFAULT_MATCH_TIMEOUT_MS;

  // Defense-in-depth: the tool layer (`src/tools/previewCustomManager.ts`)
  // catches missing fileFormat with a cleaner error message earlier. This
  // branch handles direct callers of the lib who skipped that guard.
  const fileFormat = manager.fileFormat;
  if (fileFormat !== "json" && fileFormat !== "yaml" && fileFormat !== "toml") {
    result.warnings.push(
      `customType=jsonata requires a fileFormat of 'json', 'yaml', or 'toml' (got ${
        fileFormat === undefined ? "undefined" : `'${String(fileFormat)}'`
      })`,
    );
    return result;
  }

  // managerFilePatterns still apply on the path level. matchStrings are
  // JSONata expressions — DO NOT validateRegex them; their compile errors
  // surface from the worker.
  const { extractedDeps, warnings } = result;
  for await (const { rel, content } of matchedFiles(repoPath, manager, options, result)) {
    const fileDeps: ExtractedDep[] = [];
    const parsed = await parseStructured(content, fileFormat);
    if (!parsed.ok) {
      warnings.push(
        `${rel}: failed to parse as ${fileFormat}: ${parsed.error}. No deps extracted from this file.`,
      );
      continue;
    }

    for (let i = 0; i < manager.matchStrings.length; i++) {
      const expression = manager.matchStrings[i]!;
      const res = await runEvaluateJsonataInWorker(
        expression,
        parsed.value,
        matchTimeoutMs,
      );
      if (res.timedOut) {
        warnings.push(
          `${rel}: matchStrings[${i}] JSONata expression exceeded ${matchTimeoutMs}ms and was aborted; any deps from this expression were skipped. Simplify the expression (avoid cartesian joins over large arrays) or raise matchTimeoutMs.`,
        );
        continue;
      }
      if (!res.ok) {
        warnings.push(
          `${rel}: matchStrings[${i}] JSONata compile/evaluation error: ${res.error}. No deps extracted from this expression.`,
        );
        continue;
      }
      const normalized = normalizeJsonataResult(res.result);
      if (normalized.kind === "empty") continue;
      if (normalized.kind === "shape-error") {
        warnings.push(
          `${rel}: matchStrings[${i}] JSONata expression must return an array of objects or a single object (got ${normalized.actualShape}). Adjust the expression to project a list shape like \`packages.{ "depName": name, "currentValue": version }\`. No deps extracted from this expression.`,
        );
        continue;
      }
      if (normalized.kind === "schema-error") {
        warnings.push(
          `${rel}: matchStrings[${i}] JSONata result failed Renovate's schema check: "${normalized.field}" must be a string (got ${normalized.actualType}). Renovate skips every result of this expression; project the value as a string (e.g. \`$string(version)\`). No deps extracted from this expression.`,
        );
        continue;
      }
      for (const obj of normalized.objects) {
        fileDeps.push(buildJsonataDep(rel, obj, manager));
      }
    }
    extractedDeps.push(...keepValidDeps(rel, fileDeps, warnings));
  }

  // JSONata path has no per-line concept; `hits` stays empty by design.
  // The regex `hits` shape (line, match string, named groups) doesn't map to
  // structured data, so we don't synthesize fake hits.
  return result;
}

/**
 * Output-shape normalization for JSONata results. Mirrors Renovate's
 * `QueryResultZod` (`node_modules/renovate/dist/modules/manager/custom/jsonata/schema.js`):
 *   z.union([z.array(DepObject), DepObject]).transform(
 *     input => Array.isArray(input) ? input : [input],
 *   )
 * That is: a bare object result is SILENTLY wrapped to a one-element array.
 * Without this wrap, a single-dep JSONata expression like
 *   `{ "depName": name, "currentValue": version }` against an object input
 * would extract zero deps from us and one from Renovate — a parity bug.
 * null / undefined / empty array are silent (Renovate logs a debug-only
 * "no matches" message; we mirror by not surfacing a warning).
 *
 * Each object must also pass `DepObject`: every key in
 * `JSONATA_DEP_OBJECT_KEYS` is optional but, when present, must be a string
 * (null, numbers, objects all fail, failing the whole expression's result).
 * Unknown keys are stripped, as zod's `z.object` does, so templates only ever
 * see dep fields.
 */
const JSONATA_DEP_OBJECT_KEYS = [
  "currentValue",
  "datasource",
  "depName",
  "packageName",
  "currentDigest",
  "versioning",
  "depType",
  "registryUrl",
  "extractVersion",
  "indentation",
] as const;

function normalizeJsonataResult(
  result: unknown,
):
  | { kind: "empty" }
  | { kind: "deps"; objects: Record<string, string>[] }
  | { kind: "shape-error"; actualShape: string }
  | { kind: "schema-error"; field: string; actualType: string } {
  if (result === null || result === undefined) return { kind: "empty" };
  let entries: unknown[];
  if (Array.isArray(result)) {
    if (result.length === 0) return { kind: "empty" };
    for (const entry of result) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        return { kind: "shape-error", actualShape: "array of non-object" };
      }
    }
    entries = result;
  } else if (typeof result === "object") {
    // Bare-object wrap — parity with Renovate's QueryResultZod transform.
    entries = [result];
  } else {
    return { kind: "shape-error", actualShape: `typeof === '${typeof result}'` };
  }
  const objects: Record<string, string>[] = [];
  for (const entry of entries as Record<string, unknown>[]) {
    const obj: Record<string, string> = {};
    for (const key of JSONATA_DEP_OBJECT_KEYS) {
      const v = entry[key];
      if (v === undefined) continue;
      if (typeof v !== "string") {
        return {
          kind: "schema-error",
          field: key,
          actualType: v === null ? "null" : Array.isArray(v) ? "array" : typeof v,
        };
      }
      obj[key] = v;
    }
    objects.push(obj);
  }
  return { kind: "deps", objects };
}

function buildJsonataDep(
  file: string,
  obj: Record<string, string>,
  manager: CustomManager,
): ExtractedDep {
  // `line: 1` — parsed structured data has no source-line context, so we
  // anchor all JSONata-extracted deps at the top of the file.
  const dep: Record<string, unknown> = { file, line: 1 };
  // Mirrors Renovate's JSONata `createDependency`: a non-empty template wins,
  // compiled against the schema-stripped result; otherwise a truthy result
  // field is read directly. Full Handlebars stays out of scope (same gap as
  // the regex path).
  for (const [tmplKey, depKey] of TEMPLATE_FIELD_MAP) {
    const tmpl = manager[tmplKey];
    if (typeof tmpl === "string" && tmpl) {
      dep[depKey] = applyTemplate(tmpl, obj);
    } else if (obj[depKey]) {
      dep[depKey] = obj[depKey];
    }
  }
  return dep as unknown as ExtractedDep;
}

type Strategy = "any" | "combination" | "recursive";

function resolveStrategy(
  raw: string | undefined,
  warnings: string[],
): Strategy {
  if (raw === undefined || raw === "any") return "any";
  if (raw === "combination" || raw === "recursive") return raw;
  warnings.push(
    `matchStringsStrategy='${raw}' is not supported by this preview tool; treating as 'any'. Run dry_run for full-fidelity behavior.`,
  );
  return "any";
}

interface FileMatchResult {
  hits: PreviewHit[];
  deps: ExtractedDep[];
  warnings: string[];
}

async function applyMatchStrings(
  rel: string,
  content: string,
  manager: CustomManager,
  strategy: Strategy,
  matchTimeoutMs: number,
  maxHitsPerFile: number,
): Promise<FileMatchResult> {
  if (strategy === "combination") {
    return applyCombination(rel, content, manager, matchTimeoutMs);
  }
  if (strategy === "recursive") {
    return applyRecursive(rel, content, manager, matchTimeoutMs, maxHitsPerFile);
  }
  return applyAny(rel, content, manager, matchTimeoutMs, maxHitsPerFile);
}

async function applyAny(
  rel: string,
  content: string,
  manager: CustomManager,
  matchTimeoutMs: number,
  maxHitsPerFile: number,
): Promise<FileMatchResult> {
  const hits: PreviewHit[] = [];
  const deps: ExtractedDep[] = [];
  const warnings: string[] = [];
  const lineAt = lineLocator(content);
  let perFileHits = 0;
  for (let i = 0; i < manager.matchStrings.length; i++) {
    const source = manager.matchStrings[i]!;
    const res = await callWorker(
      { mode: "matchAll", pattern: source, flags: "g", content },
      matchTimeoutMs,
    );
    if (res.timedOut) {
      warnings.push(
        `${rel}: matchStrings[${i}] /${source}/ exceeded ${matchTimeoutMs}ms and was aborted; any matches in this file for this pattern were skipped. Simplify the regex (e.g. avoid nested quantifiers like (.*)*) or raise matchTimeoutMs.`,
      );
      continue;
    }
    if (!res.ok) throw new Error(`Regex worker error: ${res.error}`);
    for (const m of res.matches) {
      if (perFileHits >= maxHitsPerFile) {
        warnings.push(
          `${rel}: capped at ${maxHitsPerFile} hits. Increase maxHitsPerFile to see more.`,
        );
        break;
      }
      const line = lineAt(m.index);
      hits.push({
        file: rel,
        matchStringIndex: i,
        line,
        match: m.match,
        groups: m.groups,
      });
      deps.push(buildExtractedDep(rel, line, m.groups, manager));
      perFileHits++;
    }
    if (perFileHits >= maxHitsPerFile) {
      // Landing exactly on the cap skips the remaining matchStrings; say so.
      const capNote = `${rel}: capped at ${maxHitsPerFile} hits. Increase maxHitsPerFile to see more.`;
      if (i < manager.matchStrings.length - 1 && !warnings.includes(capNote)) warnings.push(capNote);
      break;
    }
  }
  return { hits, deps, warnings };
}

/**
 * Mirrors Renovate's `handleCombination`: a file produces a dep unless no
 * matchString matched at all; all matches' named groups are merged
 * (later matches override earlier on key conflicts) into a single dep. We still
 * surface every match as a `hit` so the user can see which lines contributed,
 * but `extractedDeps` collapses to one entry per file.
 */
async function applyCombination(
  rel: string,
  content: string,
  manager: CustomManager,
  matchTimeoutMs: number,
): Promise<FileMatchResult> {
  const hits: PreviewHit[] = [];
  const warnings: string[] = [];
  const perStringMatches: MatchResult[][] = [];
  const lineAt = lineLocator(content);

  for (let i = 0; i < manager.matchStrings.length; i++) {
    const source = manager.matchStrings[i]!;
    const res = await callWorker(
      { mode: "matchAll", pattern: source, flags: "g", content },
      matchTimeoutMs,
    );
    if (res.timedOut) {
      warnings.push(
        `${rel}: matchStrings[${i}] /${source}/ exceeded ${matchTimeoutMs}ms and was aborted; combination strategy could not produce a dep for this file. Simplify the regex or raise matchTimeoutMs.`,
      );
      return { hits: [], deps: [], warnings };
    }
    if (!res.ok) throw new Error(`Regex worker error: ${res.error}`);
    perStringMatches.push(res.matches);
    for (const m of res.matches) {
      hits.push({
        file: rel,
        matchStringIndex: i,
        line: lineAt(m.index),
        match: m.match,
        groups: m.groups,
      });
    }
  }

  // Like Renovate, no match at all means no dep; a partial match still merges
  // and the validity filter decides.
  if (hits.length === 0) return { hits, deps: [], warnings };

  // Merge groups in match order across all matchStrings (later overrides earlier).
  const mergedGroups: Record<string, string> = {};
  for (const matches of perStringMatches) {
    for (const m of matches) Object.assign(mergedGroups, m.groups);
  }
  // Anchor the dep at the first match's line so the user can navigate to the file.
  const firstHit = hits[0]!;
  const deps = [buildExtractedDep(rel, firstHit.line, mergedGroups, manager)];
  return { hits, deps, warnings };
}

/**
 * Mirrors Renovate's `handleRecursive`: matchStrings[0] runs against the file,
 * each match's text becomes the input for matchStrings[1], and so on. At the
 * leaf level (after the last matchString), the merged groups from every level
 * become a dep. Outer-level matches contribute groups but are not themselves
 * deps; only the leaves are. `hits` reports the leaf-level matches with the
 * merged groups, which matches the `any` strategy's "one hit per dep" shape.
 */
async function applyRecursive(
  rel: string,
  content: string,
  manager: CustomManager,
  matchTimeoutMs: number,
  maxHitsPerFile: number,
): Promise<FileMatchResult> {
  const state: RecursiveState = {
    rel,
    manager,
    lineAt: lineLocator(content),
    matchTimeoutMs,
    maxHitsPerFile,
    hits: [],
    deps: [],
    warnings: [],
    capped: false,
  };
  await recurse(state, content, 0, 0, {});
  return { hits: state.hits, deps: state.deps, warnings: state.warnings };
}

interface RecursiveState {
  rel: string;
  manager: CustomManager;
  /** Line lookup over the original file content (leaf offsets are absolute). */
  lineAt: (index: number) => number;
  matchTimeoutMs: number;
  maxHitsPerFile: number;
  hits: PreviewHit[];
  deps: ExtractedDep[];
  warnings: string[];
  capped: boolean;
}

async function recurse(
  state: RecursiveState,
  content: string,
  baseOffset: number,
  index: number,
  combinedGroups: Record<string, string>,
): Promise<void> {
  if (state.capped) return;
  const { manager, rel } = state;
  if (index === manager.matchStrings.length) {
    if (state.deps.length >= state.maxHitsPerFile) {
      state.warnings.push(
        `${rel}: capped at ${state.maxHitsPerFile} hits. Increase maxHitsPerFile to see more.`,
      );
      state.capped = true;
      return;
    }
    const line = state.lineAt(baseOffset);
    state.hits.push({
      file: rel,
      matchStringIndex: manager.matchStrings.length - 1,
      line,
      match: content,
      groups: combinedGroups,
    });
    state.deps.push(buildExtractedDep(rel, line, combinedGroups, manager));
    return;
  }
  const source = manager.matchStrings[index]!;
  const res = await callWorker(
    { mode: "matchAll", pattern: source, flags: "g", content },
    state.matchTimeoutMs,
  );
  if (res.timedOut) {
    state.warnings.push(
      `${rel}: matchStrings[${index}] /${source}/ exceeded ${state.matchTimeoutMs}ms and was aborted; any matches in this file for this pattern were skipped. Simplify the regex or raise matchTimeoutMs.`,
    );
    return;
  }
  if (!res.ok) throw new Error(`Regex worker error: ${res.error}`);
  for (const m of res.matches) {
    if (state.capped) return;
    await recurse(
      state,
      m.match,
      baseOffset + m.index,
      index + 1,
      { ...combinedGroups, ...m.groups },
    );
  }
}

function buildExtractedDep(
  file: string,
  line: number,
  groups: Record<string, string>,
  manager: CustomManager,
): ExtractedDep {
  const dep: Record<string, unknown> = { file, line };
  // Named capture groups are the baseline — Renovate populates dep fields
  // directly from groups whose names match dep keys.
  for (const [, depKey] of TEMPLATE_FIELD_MAP) {
    if (depKey in groups) {
      const v = groups[depKey];
      if (v !== undefined) dep[depKey] = v;
    }
  }
  // Templates override matching named groups. As in Renovate's regex
  // `createDependency`, they also see packageFile (basename) / packageFileDir,
  // which win over same-named groups.
  const bag = {
    ...groups,
    packageFile: path.posix.basename(file),
    packageFileDir: path.posix.dirname(file),
  };
  for (const [tmplKey, depKey] of TEMPLATE_FIELD_MAP) {
    const tmpl = manager[tmplKey];
    if (typeof tmpl === "string") {
      dep[depKey] = applyTemplate(tmpl, bag);
    }
  }
  return dep as unknown as ExtractedDep;
}

/**
 * Simple `{{var}}` substitution. Renovate uses full Handlebars; we cover the
 * common case where templates reference named capture groups directly. Helpers
 * like `{{#if}}` or `{{lookup}}` are not implemented — those degrade to a
 * literal placeholder, which the user will notice in the preview.
 */
function applyTemplate(tmpl: string, groups: Record<string, string>): string {
  return tmpl.replace(/\{\{\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\}\}/g, (_, name) =>
    groups[name] ?? "",
  );
}

/**
 * RE2 (what Renovate compiles matchStrings with) accepts a leading `(?m)`;
 * JS needs the scoped form `(?m:…)`. Applied once, to the manager's matchStrings.
 */
export function normaliseInlineFlags(source: string): string {
  const m = /^\(\?([ims]+)\)/.exec(source);
  return m ? `(?${m[1]}:${source.slice(m[0].length)})` : source;
}

function validateRegex(source: string): void {
  try {
    new RegExp(source);
  } catch (err) {
    throw new Error(`Invalid regex /${source}/: ${(err as Error).message}`);
  }
}

/**
 * 1-based line number lookup for `content`, built once per file: the newline
 * offsets are collected up front and each query is a binary search (the line
 * of `index` is one more than the number of newlines before it).
 */
function lineLocator(content: string): (index: number) => number {
  const newlines: number[] = [];
  for (let i = content.indexOf("\n"); i !== -1; i = content.indexOf("\n", i + 1)) {
    newlines.push(i);
  }
  return (index) => {
    let lo = 0;
    let hi = newlines.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (newlines[mid]! < index) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

/**
 * User-supplied regex runs on its own thread with a wall-clock budget. This
 * keeps catastrophic backtracking (e.g. `(a+)+b` against `aaaa…c`) from
 * pinning the MCP server's event loop — see issue #56. Inline-eval worker
 * source avoids any build/dist resolution drift and keeps the worker
 * dependency-free.
 */
type MatchResult = { index: number; match: string; groups: Record<string, string> };
type WorkerRequest =
  | { mode: "test"; pattern: string; flags: string; paths: string[] }
  | { mode: "matchAll"; pattern: string; flags: string; content: string }
  | { mode: "evaluateJsonata"; expression: string; json: unknown };
type TestResponse = { ok: true; mode: "test"; paths: string[] };
type MatchAllResponse = { ok: true; mode: "matchAll"; matches: MatchResult[] };
type EvaluateJsonataResponse = { ok: true; mode: "evaluateJsonata"; result: unknown };
type ErrorResponse = { ok: false; error: string };
type WorkerResponse =
  | TestResponse
  | MatchAllResponse
  | EvaluateJsonataResponse
  | ErrorResponse;

const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
  try {
    const { mode } = workerData;
    if (mode === 'test') {
      const re = new RegExp(workerData.pattern, workerData.flags);
      const out = [];
      for (const p of workerData.paths) {
        re.lastIndex = 0;
        if (re.test(p)) out.push(p);
      }
      parentPort.postMessage({ ok: true, mode: 'test', paths: out });
    } else if (mode === 'matchAll') {
      const re = new RegExp(workerData.pattern, workerData.flags);
      const out = [];
      for (const m of workerData.content.matchAll(re)) {
        out.push({
          index: m.index == null ? 0 : m.index,
          match: m[0],
          groups: m.groups == null ? {} : Object.assign({}, m.groups),
        });
      }
      parentPort.postMessage({ ok: true, mode: 'matchAll', matches: out });
    } else if (mode === 'evaluateJsonata') {
      // Eval workers resolve bare specifiers from process.cwd(), so the main
      // module hands us the absolute path it resolved from the package.
      const jsonata = require(workerData.jsonataPath);
      const expr = jsonata(workerData.expression);
      const result = await expr.evaluate(workerData.json);
      parentPort.postMessage({ ok: true, mode: 'evaluateJsonata', result });
    }
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });
  }
})();
`;

// `require.resolve` only locates the module — the main process never loads
// jsonata (ADR-0003). Resolved once, on the first JSONata request.
let jsonataPath: string | undefined;

// Exported for the exit-before-message regression test only.
export async function runWorker(
  request: WorkerRequest,
  timeoutMs: number,
): Promise<WorkerResponse | "timeout"> {
  if (request.mode === "evaluateJsonata") {
    jsonataPath ??= createRequire(import.meta.url).resolve("jsonata");
  }
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { ...request, jsonataPath },
  });

  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<WorkerResponse | "timeout">((resolve, reject) => {
      // Start the timeout clock when the worker thread comes online, NOT when
      // the Worker is constructed. `matchTimeoutMs` is a budget for *user work*
      // (the regex run / JSONata eval) — charging Node's worker_threads spin-up
      // and module compilation against it makes a trivial pattern spuriously
      // "time out" on a cold/slow runner (e.g. a fast fileMatch regex tripping
      // the budget purely from bootstrap latency). A pathological expression is
      // still killed `timeoutMs` after the thread is live, so the kill-on-budget
      // safety posture (ADR-0003) is unchanged. If the worker never comes online
      // it surfaces via the 'error'/'exit' handlers below.
      // First event wins. `exit` must reject when it fires before a
      // message/error/timeout — a worker that exits without posting would
      // otherwise sit pending until the timer and be misreported as a timeout.
      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      worker.once("online", () => {
        timer = setTimeout(() => settle(() => resolve("timeout")), timeoutMs);
      });
      worker.once("message", (msg: WorkerResponse) => settle(() => resolve(msg)));
      worker.once("error", (err) => settle(() => reject(err)));
      worker.once("exit", (code) =>
        settle(() =>
          reject(new Error(`Regex worker exited (code ${code}) before returning a result`)),
        ),
      );
    });
  } finally {
    if (timer) clearTimeout(timer);
    // terminate() is idempotent and safe to call after the worker already exited.
    await worker.terminate().catch(() => {});
  }
}

type WorkerReply<M extends WorkerRequest["mode"]> =
  | { timedOut: true }
  | { timedOut: false; ok: false; error: string }
  | ({ timedOut: false; ok: true } & Omit<Extract<WorkerResponse, { mode: M }>, "ok" | "mode">);

/**
 * Typed round-trip for one worker request: the reply's payload is keyed by
 * the request's `mode`. A worker error comes back as `{ ok: false, error }` —
 * the regex callers treat that as an internal failure and throw; the JSONata
 * caller surfaces it as a per-expression warning.
 */
async function callWorker<M extends WorkerRequest["mode"]>(
  request: Extract<WorkerRequest, { mode: M }>,
  timeoutMs: number,
): Promise<WorkerReply<M>> {
  const response = await runWorker(request, timeoutMs);
  if (response === "timeout") return { timedOut: true };
  if (!response.ok) return { timedOut: false, ok: false, error: response.error };
  if (response.mode !== request.mode) {
    throw new Error(`Regex worker returned wrong mode: ${response.mode}`);
  }
  const { ok: _ok, mode: _mode, ...payload } = response;
  return { timedOut: false, ok: true, ...payload } as WorkerReply<M>;
}

export function runEvaluateJsonataInWorker(
  expression: string,
  json: unknown,
  timeoutMs: number,
): Promise<WorkerReply<"evaluateJsonata">> {
  return callWorker({ mode: "evaluateJsonata", expression, json }, timeoutMs);
}

/**
 * Honor `.gitignore` like git does: each `.gitignore` applies to the subtree it
 * lives in, patterns are resolved relative to that directory. We keep a stack
 * of `(prefix, Ignore)` levels as we descend. `.git/info/exclude` is loaded at
 * the root level. `SKIP_DIRS` stays as a safety net so `.git/` and
 * `node_modules/` get pruned even when no `.gitignore` is present (e.g. the
 * user pointed the tool at a non-git directory).
 */
interface IgnoreLevel {
  /** Prefix relative to repo root, with trailing `/` (empty string for root). */
  prefix: string;
  ig: Ignore;
}

async function readMaybe(abs: string): Promise<string | null> {
  try {
    return await fs.readFile(abs, "utf8");
  } catch {
    return null;
  }
}

async function loadGitignore(
  root: string,
  relDir: string,
  levels: IgnoreLevel[],
): Promise<IgnoreLevel[]> {
  const content = await readMaybe(path.join(root, relDir, ".gitignore"));
  if (!content) return levels;
  const posixPrefix = relDir === "" ? "" : `${toPosix(relDir)}/`;
  return [...levels, { prefix: posixPrefix, ig: ignore().add(content) }];
}

/**
 * Git precedence: the deepest `.gitignore` with an opinion on the path wins, so
 * levels are checked deepest-first and the first `ignored` / `unignored` answer
 * decides. A child `!` cannot re-include under an excluded parent directory;
 * the walk never descends into an ignored directory, so that case never gets here.
 */
function isIgnored(
  relPath: string,
  isDir: boolean,
  levels: IgnoreLevel[],
): boolean {
  for (let i = levels.length - 1; i >= 0; i--) {
    const level = levels[i];
    if (!level) continue;
    const sub =
      level.prefix === ""
        ? relPath
        : relPath.startsWith(level.prefix)
          ? relPath.slice(level.prefix.length)
          : null;
    if (sub === null || sub === "") continue;
    // `ignore` treats a trailing slash as "this is a directory", which is what
    // lets patterns like `dist/` match directory paths.
    const { ignored, unignored } = level.ig.test(isDir ? `${sub}/` : sub);
    if (ignored) return true;
    if (unignored) return false;
  }
  return false;
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

async function* walk(root: string): AsyncGenerator<string> {
  // Seed the root level with `.gitignore` plus `.git/info/exclude` (the
  // per-clone exclude file). Both are optional.
  const rootIg = ignore();
  const rootGitignore = await readMaybe(path.join(root, ".gitignore"));
  if (rootGitignore) rootIg.add(rootGitignore);
  const infoExclude = await readMaybe(path.join(root, ".git", "info", "exclude"));
  if (infoExclude) rootIg.add(infoExclude);
  const rootLevels: IgnoreLevel[] = [{ prefix: "", ig: rootIg }];

  yield* walkDir(root, "", rootLevels);
}

async function* walkDir(
  root: string,
  relDir: string,
  levels: IgnoreLevel[],
): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(path.join(root, relDir), { withFileTypes: true });
  } catch {
    return;
  }

  // A nested `.gitignore` only affects this directory's subtree — add it to
  // the stack on entry. (The root `.gitignore` is already in `levels`.)
  const dirLevels = relDir === "" ? levels : await loadGitignore(root, relDir, levels);

  for (const entry of entries) {
    const relPath =
      relDir === "" ? entry.name : `${toPosix(relDir)}/${entry.name}`;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      if (isIgnored(relPath, true, dirLevels)) continue;
      yield* walkDir(root, path.join(relDir, entry.name), dirLevels);
    } else if (entry.isFile()) {
      if (isIgnored(relPath, false, dirLevels)) continue;
      // Always emit POSIX-style paths so users on macOS/Linux/Windows write
      // the same managerFilePatterns.
      yield toPosix(relPath);
    }
  }
}
