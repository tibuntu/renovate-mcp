import { promises as fs, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import JSON5 from "json5";
import { z } from "zod";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/server";
import { locateConfig } from "./configLocations.js";
import { parseHostTokens } from "./hostTokens.js";
import { pathString, refString, repoString } from "./inputLimits.js";
import { fetchRepo } from "./repoFetch.js";
import type { ServerMode } from "./serverMode.js";
import { errorResult } from "./toolResults.js";
import { isRecord } from "./util.js";

// MCP tool annotations (documented in docs/tools.md). Every tool except
// write_config is read-only; "open world" marks tools that can reach the
// network under some input (registries, platform API, external presets).

export const OFFLINE_READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
export const NETWORK_READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  ...OFFLINE_READ_ONLY_ANNOTATIONS,
  openWorldHint: true,
};

// Prefix of every "no config in this repo" message. The onboard-repo prompt
// tells the model to expect it, so it must not drift between call sites.
export const NO_CONFIG_FOUND = "No Renovate configuration found";

// Input rules shared by every tool (documented under "Common input rules" in
// docs/tools.md). Each helper returns an error message rather than an MCP
// result so the tools keep one `{ isError, content }` shape at the call site.

/** Null when `repoPath` is an absolute path to an existing directory, else the error text. */
export async function assertRepoDir(repoPath: string): Promise<string | null> {
  const stat = path.isAbsolute(repoPath) ? await fs.stat(repoPath).catch(() => null) : null;
  return stat?.isDirectory()
    ? null
    : `repoPath must be an absolute path to an existing directory (got: ${repoPath})`;
}

export interface ConfigSource {
  config: Record<string, unknown>;
  /** Repo-relative path of the located file; absent for inline content. */
  path?: string;
}

/** A tool's config source: inline `configContent`, or the config located under `repoPath`. */
export async function loadConfigSource(input: {
  repoPath?: string;
  configContent?: Record<string, unknown>;
}): Promise<ConfigSource | { error: string }> {
  const { repoPath, configContent } = input;
  // Presence, not truthiness: an empty repoPath is a bad path, not a missing one.
  if (repoPath !== undefined && configContent !== undefined) {
    return { error: "Pass either repoPath or configContent, not both." };
  }
  if (configContent !== undefined) return { config: configContent };
  if (repoPath === undefined) return { error: "Provide either repoPath or configContent." };
  const repoError = await assertRepoDir(repoPath);
  if (repoError) return { error: repoError };
  const located = await locateConfig(repoPath);
  if (!located) return { error: `${NO_CONFIG_FOUND} in ${repoPath}.` };
  return { config: located.config, path: located.relPath };
}

// Mode-aware input helpers. Stdio tools take a local `repoPath`; service-mode
// tools take an allowlisted `repo` (+ `ref`) that is fetched into a throwaway
// clone, and their schemas are strict so a stdio-only input is rejected rather
// than silently ignored.

export type RepoInput = { repoPath?: string; repo?: string; ref?: string };

/** `z.object(shape)` in stdio; strict in service mode, so an input the service contract removed is rejected. Use it for nested objects too. */
export function toolInput<S extends z.ZodRawShape>(mode: ServerMode, shape: S): z.ZodObject<S> {
  return mode.kind === "service" ? (z.strictObject(shape) as unknown as z.ZodObject<S>) : z.object(shape);
}

type RepoFields = {
  repoPath: z.ZodOptional<z.ZodString>;
  repo: z.ZodOptional<z.ZodString>;
  ref: z.ZodOptional<z.ZodString>;
};

/** The repository field(s): `repoPath` in stdio, `repo` + optional `ref` in service mode. Typed as all three optional; only the mode's keys exist at runtime. */
export function repoFields(mode: ServerMode, description: string, opts: { optional?: boolean } = {}): RepoFields {
  const maybe = (s: z.ZodString) => (opts.optional ? s.optional() : s);
  const fields =
    mode.kind === "stdio"
      ? { repoPath: maybe(pathString(description)) }
      : {
          repo: maybe(repoString(description)),
          ref: refString("Branch or tag to fetch. Default: the repository's default branch.").optional(),
        };
  return fields as unknown as RepoFields;
}

/** `shape` in stdio, `{}` at runtime in service mode. Every field passed here must be optional. */
export function stdioOnly<S extends z.ZodRawShape>(mode: ServerMode, shape: S): S {
  return mode.kind === "stdio" ? shape : ({} as S);
}

/** Every string in `value` (keys included, any depth) passed through `relabel`. */
function replaceDeep<T>(value: T, relabel: (s: string) => string): T {
  if (typeof value === "string") return relabel(value) as T;
  if (Array.isArray(value)) return value.map((v) => replaceDeep(v, relabel)) as T;
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [relabel(k), replaceDeep(v, relabel)]),
    ) as T;
  }
  return value;
}

/**
 * Replaces the clone `dir`, its parent temp directory, and both again as
 * spelled under the unresolved `tmpdir()` (macOS `/var` vs `/private/var`, a
 * symlinked `/tmp`) with `repo`. Longest first, so a prefix is never half-replaced.
 */
function cloneRelabeler(dir: string, repo: string): (s: string) => string {
  const parent = path.dirname(dir);
  const unresolvedParent = path.join(tmpdir(), path.basename(parent));
  return pathRelabeler([dir, parent, path.join(unresolvedParent, path.basename(dir)), unresolvedParent], repo);
}

/** Replaces every spelling in `paths` with `label`, longest first so a prefix is never half-replaced. */
export function pathRelabeler(paths: string[], label: string): (s: string) => string {
  const spellings = [...new Set(paths)].sort((a, b) => b.length - a.length);
  return (s) => spellings.reduce((acc, from) => acc.replaceAll(from, label), s);
}

/** `p`, plus its spelling under the other form of `tmpdir()` (resolved vs as given) when it lies under it. */
export function tmpSpellings(p: string): string[] {
  const given = tmpdir();
  const real = realpathOrSelf(given);
  for (const [from, to] of [[given, real], [real, given]] as const) {
    if (p.startsWith(from + path.sep)) return [p, to + p.slice(from.length)];
  }
  return [p];
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * One pass over `map`, longest `from` first, so a replaced span is never
 * matched again. A `from` only matches as a whole path: not after a
 * path-name character (`docker/tmp`, `example.com/tmp`, `~/tmp` stay) and not
 * before one (`/tmpl`, `/tmp.x` stay; a sentence-ending full stop is fine).
 * After `/` or `:` it does match, so `file:///tmp` and PATH-style lists are
 * covered. One-character entries such as `/` are dropped.
 */
export function boundaryRelabeler(map: Array<[from: string, to: string]>): (s: string) => string {
  const lookup = new Map(map.filter(([from]) => from.length > 1));
  if (lookup.size === 0) return (s) => s;
  const alternatives = [...lookup.keys()]
    .sort((a, b) => b.length - a.length)
    .map((f) => f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(?<![\\w.@~-])(?:${alternatives.join("|")})(?![\\w-]|\\.\\w)`, "g");
  return (s) => s.replace(re, (m) => lookup.get(m)!);
}

/** Server directories service-mode output must not name, both spellings each: Renovate's cache/base dir, `$HOME`, `tmpdir()`. */
export function serverPathMap(env: NodeJS.ProcessEnv = process.env): Array<[string, string]> {
  const entries: Array<[string | undefined, string]> = [
    [env.RENOVATE_CACHE_DIR, "<renovate-cache>"],
    [env.RENOVATE_BASE_DIR, "<renovate-base>"],
    [homedir(), "<home>"],
    [tmpdir(), "<tmp>"],
  ];
  return entries.flatMap(([p, label]): Array<[string, string]> =>
    // path.resolve drops a trailing slash (RENOVATE_CACHE_DIR=/opt/c/).
    p && path.isAbsolute(p) ? [[path.resolve(p), label], [realpathOrSelf(p), label]] : [],
  );
}

/** Run `body` on the repository directory. `label` is what messages should call it: `repoPath` in stdio, the `repo` name in service mode. */
export async function withRepo(
  mode: ServerMode,
  input: RepoInput,
  signal: AbortSignal | undefined,
  body: (dir: string, label: string) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  if (mode.kind === "stdio") {
    const { repoPath } = input;
    // ponytail: "undefined" is relative, so an absent repoPath gets the same message with `(got: undefined)`.
    const repoError = await assertRepoDir(repoPath ?? "undefined");
    if (repoError) return errorResult(repoError);
    return body(repoPath!, repoPath!);
  }
  const repo = input.repo ?? "";
  const fetched = await fetchRepo(mode.service, { repo, ref: input.ref }, { signal });
  if (!fetched.ok) return errorResult(fetched.error);
  // The clone path is server-internal: every result string, and a thrown error, names the repo instead.
  const relabel = cloneRelabeler(fetched.dir, repo);
  try {
    return replaceDeep(await body(fetched.dir, repo), relabel);
  } catch (err) {
    if (err instanceof Error) {
      err.message = relabel(err.message);
      if (err.stack) err.stack = relabel(err.stack);
      throw err;
    }
    throw typeof err === "string" ? relabel(err) : err;
  } finally {
    await fetched.remove();
  }
}

/** `configContent`, or the config located in the repository. `src.dir` is set when a repository was used. */
export async function withConfigSource(
  mode: ServerMode,
  input: RepoInput & { configContent?: Record<string, unknown> },
  signal: AbortSignal | undefined,
  body: (src: ConfigSource & { dir?: string; label?: string }) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  if (mode.kind === "stdio") {
    const src = await loadConfigSource(input);
    if ("error" in src) return errorResult(src.error);
    const { repoPath } = input;
    return body(repoPath === undefined ? src : { ...src, dir: repoPath, label: repoPath });
  }
  const { repo, configContent } = input;
  if (repo !== undefined && configContent !== undefined) {
    return errorResult("Pass either repo or configContent, not both.");
  }
  if (configContent !== undefined) return body({ config: configContent });
  if (repo === undefined) return errorResult("Provide either repo or configContent.");
  return withRepo(mode, input, signal, async (dir, label) => {
    const located = await locateConfig(dir);
    if (!located) return errorResult(`${NO_CONFIG_FOUND} in ${label}.`);
    return body({ config: located.config, path: located.relPath, dir, label });
  });
}

/**
 * Null when exactly one of `configPath` / `configContent` is present and a
 * given `configPath` is absolute, else the error text. Presence, not
 * truthiness: `configPath: ""` is a bad path, not a missing one.
 */
export function checkConfigFileInput(
  input: { configPath?: string; configContent?: unknown },
  mode?: ServerMode,
): string | null {
  const { configPath, configContent } = input;
  if ((configPath === undefined) === (configContent === undefined)) {
    return mode?.kind === "service" ? "Pass `configContent`." : "Pass exactly one of `configPath` or `configContent`.";
  }
  if (configPath !== undefined && !path.isAbsolute(configPath)) {
    return "`configPath` must be an absolute path.";
  }
  return null;
}

/** A `configPath` file (JSON, JSONC or JSON5) or inline `configContent`, as a config object. */
export async function loadConfigFile(
  input: { configPath?: string; configContent?: unknown },
  mode?: ServerMode,
): Promise<
  { ok: true; config: Record<string, unknown>; path?: string } | { ok: false; error: string }
> {
  const inputError = checkConfigFileInput(input, mode);
  if (inputError) return { ok: false, error: inputError };
  const { configPath, configContent } = input;
  if (configPath === undefined) {
    return isRecord(configContent)
      ? { ok: true, config: configContent }
      : { ok: false, error: "`configContent` must be a JSON object." };
  }
  let parsed: unknown;
  try {
    // JSON5 is a superset of the JSONC Renovate accepts in any config file.
    parsed = JSON5.parse(await fs.readFile(configPath, "utf8"));
  } catch (err) {
    return {
      ok: false,
      error: `Could not read or parse config at ${configPath}: ${(err as Error).message}`,
    };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: `Config at ${configPath} must be a JSON object.` };
  }
  return { ok: true, config: parsed, path: configPath };
}

/**
 * Null unless the call fetches external presets and `RENOVATE_MCP_HOST_TOKENS`
 * is malformed; then the error text, so the tool refuses before any fetch.
 */
export function hostTokensError(fetchExternal: boolean | undefined): string | null {
  if (!fetchExternal) return null;
  const parsed = parseHostTokens();
  return parsed.ok ? null : parsed.error;
}

// The file types Renovate's config loader parses as data. Every other type it
// accepts (.js, .cjs, .mjs, .ts, .cts, .mts) it `import()`s, executing it.
const DATA_CONFIG_EXTENSIONS = [".json", ".json5", ".jsonc", ".yaml", ".yml"];

/** Null when Renovate would parse `configPath` as data (never execute it), else the error text. */
export function configPathFormatError(configPath: string): string | null {
  if (path.basename(configPath) === ".renovaterc") return null;
  const ext = path.extname(configPath);
  if (DATA_CONFIG_EXTENSIONS.includes(ext)) return null;
  return `configPath must be a data config file (${DATA_CONFIG_EXTENSIONS.join(", ")} or .renovaterc); got ${ext ? `\`${ext}\`` : "no extension"} (${configPath}). Script configs are never loaded; pass the config as configContent instead.`;
}

// `disclaimer` texts. The preview ones are shared by every tool on the same
// worker (merge worker: resolve_config / explain_config; matcher worker:
// test_package_rules / annotate_dry_run); the faithful ones are per tool.

export const MERGE_PREVIEW_DISCLAIMER =
  "The faithful merge worker was unavailable, so this used a simplified in-process merge (arrays concat, objects merge, scalars overwrite) — see warnings. Run dry_run for authoritative output.";
export const MATCH_PREVIEW_DISCLAIMER =
  "The faithful matcher worker was unavailable, so this used an approximate glob-only preview (matchPackageNames / matchDepNames / matchManagers / matchDatasources / matchFileNames / matchCategories only); rules using any other matcher are reported as unevaluatable. Run dry_run for authoritative output.";

export const RESOLVE_CONFIG_FAITHFUL_DISCLAIMER =
  "Presets are merged with Renovate's own mergeChildConfig (run in a worker thread), so array/object merge semantics are faithful. Handlebars expressions other than positional {{argN}} are still left verbatim, and resolve_config does not run datasource lookups — run dry_run for full config resolution.";
export const EXPLAIN_CONFIG_FAITHFUL_DISCLAIMER =
  "Provenance is reconstructed from Renovate's own mergeChildConfig (run in a worker thread), so leaf values match resolve_config exactly. A preset that re-asserts an already-set value is not listed as a separate contributor — attribution credits whoever changed the value. Handlebars other than {{argN}} is left verbatim; run dry_run for full config resolution.";
export const TEST_PACKAGE_RULES_FAITHFUL_DISCLAIMER =
  "Rules are evaluated with Renovate's real matchers (run in a worker thread), so match decisions are faithful for the fields you supplied. Matchers needing post-lookup data you didn't supply (matchUpdateTypes, matchCurrentVersion, matchNewValue, matchCurrentAge) or the merge-confidence API (matchConfidence) are reported under `unevaluatable`, NOT as non-matches. matchJsonata results are advisory (the expression may read fields you didn't supply). Run dry_run for full-fidelity resolution.";
export const RENDER_PREVIEW_DISCLAIMER =
  "Names are rendered with Renovate's own template engine and branch-name generator against the merged config, but only from the fields you supplied plus what they imply (newVersion → newMajor/newMinor/newPatch, depName → depNameSanitized, updateType → isMajor/…). The post-lookup fields Renovate computes at run time are otherwise empty — `missingTemplateVariables` names the ones that reached the output. A groupName is rendered as a multi-update group. This is always a preview; run dry_run for the names Renovate will actually use.";
export const EXPLAIN_SCHEDULE_FAITHFUL_DISCLAIMER =
  "Windows come from Renovate's own schedule validator and matcher (hasValidSchedule / cronMatches / @breejs/later, run in a worker thread), probed every hour over a 366-day horizon, so they match what Renovate's isScheduledNow decides. Renovate only starts work during a window, and only on a run that falls inside it — the real PR time also depends on how often your Renovate runs.";
export const ANNOTATE_DRY_RUN_FAITHFUL_DISCLAIMER =
  "Each update is attributed using Renovate's real matchers (run in a worker thread) against the facts present in the dry_run report. Matchers needing data the report doesn't carry are reported under each update's `unevaluatable` and aggregated in `fieldGaps`, NOT as non-matches. matchConfidence needs the merge-confidence API (unevaluatable offline); matchJsonata is advisory. Run dry_run for full-fidelity resolution.";
