import { PRESETS, REMOVED_PRESETS } from "../data/presets.generated.js";
import { fetchExternalPreset, type FetchResult } from "./externalPresetFetcher.js";
import { HOSTED_PLATFORMS, type HostedPlatform } from "./gitRemote.js";
import { homeScope } from "./hostTokens.js";
import { runMerge } from "./mergeWorker.js";
import { materializeNestedSteps, NESTED_STEPS_KEY } from "./nestedSteps.js";
import { isRecord } from "./util.js";

export interface UnresolvedPreset {
  preset: string;
  reason: string;
}

export interface PresetWarning {
  preset: string;
  message: string;
}

/**
 * `"faithful"` when the resolved config came from Renovate's real
 * `mergeChildConfig` (the worker path); `"preview"` when the worker was
 * unavailable and we fell back to the in-process approximate merge.
 */
export type MergeQuality = "faithful" | "preview";

export interface ResolveResult {
  resolved: Record<string, unknown>;
  presetsResolved: string[];
  presetsUnresolved: UnresolvedPreset[];
  warnings: PresetWarning[];
  mergeQuality: MergeQuality;
}

/**
 * Sentinel used as the `label`/`source` of contributions that come from the
 * user's own input config (the keys that are siblings of `extends`, not from
 * any preset). Angle brackets cannot appear in a real preset reference, so this
 * never collides with one.
 */
export const OWN_SOURCE = "<own>";

/** `PresetWarning.preset` of the aggregated nested-`extends` notice. */
const NESTED_EXTENDS_SOURCE = "<nested-extends>";

/** Keys Renovate's resolver never descends into (opaque payloads, not config). */
export const UNRESOLVED_KEYS = ["content", "onboardingConfig"];

/**
 * Paths of every object below the root that carries an `extends` key
 * (`packageRules[0].extends`, `lockFileMaintenance.extends`). The root's own
 * `extends` is never reported; the `extends` value itself is not descended.
 * After expansion only nested presets that could not be resolved are left.
 */
export function findNestedExtends(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => findNestedExtends(v, `${path}[${i}]`));
  }
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => {
    const here = path ? `${path}.${k}` : k;
    if (UNRESOLVED_KEYS.includes(k)) return [];
    if (k === "extends") return path ? [here] : [];
    // A folded nested object: its steps all describe the object at `path`.
    if (k === NESTED_STEPS_KEY && Array.isArray(v)) return v.flatMap((c) => findNestedExtends(c, path));
    return findNestedExtends(v, here);
  });
}

export interface MergeStep {
  /** Preset entry exactly as written in `extends`, or OWN_SOURCE for own keys. */
  label: string;
  /** Parent preset chain that brought this config in, outermost first. */
  via: string[];
  /** Extends-stripped, args-substituted body contributed by `label`. */
  config: Record<string, unknown>;
}

export interface CollectResult {
  steps: MergeStep[];
  presetsResolved: string[];
  presetsUnresolved: UnresolvedPreset[];
  warnings: PresetWarning[];
}

/**
 * Platforms `local>` presets can be routed through via the `platform` input.
 * Same list the git-remote classifier uses, so `check_setup`'s hints and the
 * fetcher can never disagree about which platforms exist.
 */
export const FETCH_PLATFORMS = HOSTED_PLATFORMS;
export type FetchPlatform = HostedPlatform;

export interface ResolveOptions {
  /**
   * When true, fetch external presets (github>, gitlab>, gitea>, forgejo>, …) over the network.
   * Callers must reject a malformed `RENOVATE_MCP_HOST_TOKENS` with `hostTokensError` before
   * passing true: the resolver no longer checks it itself.
   */
  fetchExternal?: boolean;
  /** Per-request fetch timeout; forwarded to the external fetcher. */
  timeoutMs?: number;
  /**
   * API base URL `local>` presets are fetched from — e.g.
   * `https://gitlab.example.com/api/v4`. Like Renovate, it never reroutes
   * `github>` / `gitlab>` / `gitea>` / `forgejo>`, which always go to their
   * public host. Routing only: tokens bind to the env scope (ADR-0008).
   */
  endpoint?: string;
  /**
   * The platform `local>` presets live on: `local>owner/repo` is fetched as
   * `<platform>>owner/repo` against `endpoint` (or the platform's public API).
   * Routing only, like `endpoint`.
   */
  platform?: FetchPlatform;
  /** Injectable for tests. Defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
}

export type ExternalSource =
  | "github"
  | "gitlab"
  | "gitea"
  | "forgejo"
  | "bitbucket"
  | "local"
  | "npm";

type SourceClassification =
  | { fetchable: true }
  | { fetchable: false; reason: string };

/**
 * Single source of truth for "can resolve_config ever fetch this external
 * preset?". Used by both the resolver (to short-circuit before branching on the
 * `externalPresets` flag) and the fetcher (to produce the same reason once the
 * flag is on) — so a `local>` preset, say, returns the identical unresolved
 * reason regardless of the flag.
 *
 * - `github`, `gitlab`, `gitea`, `forgejo`: fetchable over HTTPS.
 * - `bitbucket`: fetchable over HTTPS, but only ever reached through `local>`
 *   plus `platform: "bitbucket"` — Renovate has no `bitbucket>` prefix, so
 *   `parsePreset` refuses that spelling before classification.
 * - `local`: structurally unsupported without a `platform` to route through.
 * - `npm`: unsupported by resolve_config — would need a registry fetch plus
 *   tarball extraction; the reason points users at `dry_run` instead.
 */
export function classifyExternalSource(source: ExternalSource): SourceClassification {
  switch (source) {
    case "github":
    case "gitlab":
    case "gitea":
    case "forgejo":
    case "bitbucket":
      return { fetchable: true };
    case "local":
      return {
        fetchable: false,
        reason:
          "local> presets need a platform context. Pass `platform` (one of github, gitlab, gitea, forgejo, bitbucket) plus `endpoint` to resolve_config, or set `RENOVATE_PLATFORM` / `RENOVATE_ENDPOINT` on the MCP server, so they're routed through your platform's API. For full-fidelity merging (hostRules, regexManagers, etc.), run `dry_run` with the same params instead.",
      };
    case "npm":
      return {
        fetchable: false,
        reason:
          "npm-hosted presets are not supported by resolve_config. Run dry_run for full-fidelity resolution via the Renovate CLI, or host the preset on a git platform (github>, gitlab>, gitea>, forgejo>).",
      };
  }
}

export interface ParsedPreset {
  /** Canonical identifier used as map key and for cycle detection. */
  key: string;
  /** Original un-normalized string as it appeared in `extends`. */
  original: string;
  args: string[];
  /** For external (non-builtin) presets. */
  source?: ExternalSource;
  /** Git sources: "owner/repo". npm: the package name. */
  repoPath?: string;
  /** Optional `:presetName` fragment. */
  presetName?: string;
  /** Optional `//subpath` fragment. */
  subpath?: string;
  /** Optional `#ref` (branch/tag/commit) fragment. */
  ref?: string;
  /**
   * Set when parsing already determined the preset cannot be resolved — e.g.
   * an unknown source prefix like `xyz>foo/bar`. `loadPresetBody` short-circuits
   * to the unresolved list with this reason.
   */
  unresolvableReason?: string;
}

/** One expansion's fetch settings plus the accumulators every step appends to. */
interface ExpandContext extends CollectResult {
  fetchExternal: boolean;
  timeoutMs: number | undefined;
  endpoint: string | undefined;
  platform: FetchPlatform | undefined;
  fetchImpl: typeof fetch | undefined;
  cache: Map<string, Promise<FetchResult>>;
  /** Preset keys on the current expansion path, for cycle detection. */
  stack: string[];
  /** Unresolved records already left on a deeper nested object's `extends`. */
  claimedUnresolved: Set<UnresolvedPreset>;
  /**
   * > 0 while expanding an object below the root. Presets resolved there are
   * folded in but not listed in `presetsResolved` (config:recommended alone
   * expands over a thousand monorepo / packages presets inside packageRules).
   */
  nestedDepth: number;
}

/**
 * Resolve a Renovate config by expanding every preset in `extends`. Built-in
 * presets resolve offline against the committed catalogue; external presets
 * (`github>`, `gitlab>`, …) are only fetched when `fetchExternal` is true —
 * otherwise they land in `presetsUnresolved` with a network reason.
 */
export async function resolveConfig(
  config: Record<string, unknown>,
  options: ResolveOptions = {},
): Promise<ResolveResult> {
  const { steps, presetsResolved, presetsUnresolved, warnings } =
    await collectMergeSteps(config, options);
  const configs = steps.map((s) => s.config);

  try {
    const { merged } = await runMerge(configs);
    return {
      resolved: merged,
      presetsResolved,
      presetsUnresolved,
      warnings,
      mergeQuality: "faithful",
    };
  } catch (err) {
    // Graceful degradation: the faithful merge worker is unavailable (e.g.
    // renovate not installed, or a pathological cold-load timeout). Fall back
    // to the in-process approximate merge so a previously-offline-instant tool
    // never hard-fails — and signal the reduced fidelity via mergeQuality.
    const resolved = configs.reduce<Record<string, unknown>>(
      (acc, c) => mergeConfig(acc, materializeApproximate(c)),
      {},
    );
    warnings.push({
      preset: "<merge>",
      message: `Faithful merge worker unavailable (${
        err instanceof Error ? err.message : String(err)
      }); fell back to approximate merge. Run dry_run for authoritative output.`,
    });
    return {
      resolved,
      presetsResolved,
      presetsUnresolved,
      warnings,
      mergeQuality: "preview",
    };
  }
}

/**
 * Flatten a config's preset tree into the ordered sequence of leaf configs that
 * resolve_config / explain_config fold. DFS order, own-keys-last-per-node, so a
 * left-fold of `steps.map(s => s.config)` reproduces the nested merge — every
 * key type in Renovate's `mergeChildConfig` is left-associative, so flattening
 * is equivalent to the nested fold. Shared by both tools so they can never drift
 * on *which* configs merge in *what* order. This collects only; it does not
 * merge (the worker-isolated faithful merge runs separately, see `mergeWorker`).
 */
export async function collectMergeSteps(
  config: Record<string, unknown>,
  options: ResolveOptions = {},
): Promise<CollectResult> {
  // The `local>` route (ADR-0008), env fallbacks included. Tokens never
  // follow it: they bind to the env scope only.
  const scope = homeScope({ platform: options.platform, endpoint: options.endpoint });
  const ctx: ExpandContext = {
    steps: [],
    presetsResolved: [],
    presetsUnresolved: [],
    warnings: [],
    stack: [],
    fetchExternal: options.fetchExternal ?? false,
    timeoutMs: options.timeoutMs,
    endpoint: scope.endpoint,
    platform: scope.platform,
    fetchImpl: options.fetchImpl,
    cache: new Map(),
    claimedUnresolved: new Set(),
    nestedDepth: 0,
  };

  await collectSteps(config, null, [], [], ctx);
  const nested = ctx.steps.flatMap((s) =>
    findNestedExtends(s.config).map((p) => `${s.label}: ${p}`),
  );
  if (nested.length > 0) {
    ctx.warnings.push({
      preset: NESTED_EXTENDS_SOURCE,
      message: `${nested.length} nested \`extends\` could not be expanded (e.g. ${nested.slice(0, 3).join(", ")}). Renovate expands \`extends\` inside packageRules, lockFileMaintenance and other objects; the presets listed there could not be resolved (see presetsUnresolved), so the settings they would pull in are missing and the unresolved entries are left in place. Run dry_run for full fidelity.`,
    });
  }
  const { steps, presetsResolved, presetsUnresolved, warnings } = ctx;
  return { steps, presetsResolved, presetsUnresolved, warnings };
}

async function collectSteps(
  input: Record<string, unknown>,
  ownerName: string | null,
  viaChain: string[],
  inheritedIgnore: string[],
  ctx: ExpandContext,
): Promise<void> {
  // Renovate's resolveConfigPresets: a non-empty inherited list (the root's)
  // wins; otherwise this node's own list governs its subtree.
  const ignorePresets =
    inheritedIgnore.length > 0
      ? inheritedIgnore
      : Array.isArray(input.ignorePresets)
        ? (input.ignorePresets as string[])
        : [];
  // Renovate declares `extends` with `allowString`: a bare string is one preset.
  const rawExtends = typeof input.extends === "string" ? [input.extends] : input.extends;
  if (Array.isArray(rawExtends) && rawExtends.length > 0) {
    // Children of `input` are reached by going through `ownerName` (if any).
    // The user's root has no name; for it `viaChain` and `childVia` are equal.
    const childVia = ownerName === null ? viaChain : [...viaChain, ownerName];

    for (const entry of rawExtends) {
      if (typeof entry !== "string") {
        ctx.presetsUnresolved.push({
          preset: String(entry),
          reason: "Preset entry must be a string.",
        });
        continue;
      }

      if (ignorePresets.includes(entry)) continue;

      const redirect = followRemovedPresets(entry);
      if (redirect.kind === "cycle") {
        ctx.presetsUnresolved.push({
          preset: entry,
          reason: `Cycle detected in Renovate's removed/renamed preset map: ${redirect.chain.join(" → ")}`,
        });
        continue;
      }
      if (redirect.kind === "removed") {
        ctx.warnings.push({
          preset: entry,
          message: `Preset "${entry}" was removed in Renovate and is ignored (it resolves to nothing); remove it from \`extends\` (migrate_config does this).`,
        });
        if (ctx.nestedDepth === 0) ctx.presetsResolved.push(entry);
        continue;
      }
      const renamedTo = redirect.kind === "renamed" ? redirect.target : null;
      // The target carries no args, so the original entry's args never apply
      // (same as Renovate). `original` stays what the user wrote so unresolved
      // records and labels name the entry as written.
      const parsed =
        renamedTo === null
          ? parsePreset(entry)
          : { ...parsePreset(renamedTo), original: entry };
      if (ctx.stack.includes(parsed.key)) {
        ctx.presetsUnresolved.push({
          preset: entry,
          reason: `Cycle detected: ${[...ctx.stack, parsed.key].join(" → ")}`,
        });
        continue;
      }

      const unresolvedBefore = ctx.presetsUnresolved.length;
      const body = await loadPresetBody(parsed, ctx);
      if (renamedTo !== null) {
        if (!body) {
          for (const u of ctx.presetsUnresolved.slice(unresolvedBefore)) {
            u.reason += ` (Renovate renamed "${entry}" to "${renamedTo}".)`;
          }
        } else {
          ctx.warnings.push({
            preset: entry,
            message: `Preset "${entry}" was renamed in Renovate to "${renamedTo}" and was resolved as that preset; update \`extends\` (migrate_config does this).`,
          });
        }
      }
      if (!body) continue;

      const { value, missingArgs, unknownTemplates } = applyArgs(
        body,
        parsed.args,
      );
      recordTemplateWarnings(
        entry,
        parsed.args.length,
        missingArgs,
        unknownTemplates,
        ctx.warnings,
      );
      ctx.stack.push(parsed.key);
      await collectSteps(
        value as Record<string, unknown>,
        entry,
        childVia,
        ignorePresets,
        ctx,
      );
      ctx.stack.pop();
      if (ctx.nestedDepth === 0) ctx.presetsResolved.push(entry);
    }
  }

  // Own keys (siblings of `extends`) merge last for this node. Skip empty
  // own-key sets so a single-preset config stays a single step (no worker).
  // Renovate's resolveConfigPresets deletes `ignorePresets` at every level,
  // the root included.
  const { extends: _drop, ignorePresets: _ignored, ...rest } = input;
  if (Object.keys(rest).length > 0) {
    // Renovate's resolveConfigPresets then resolves every child object (and
    // every object in an array) the same way, with this node's ignore list and
    // expansion path.
    const ownKeys: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      ownKeys[key] = await expandNested(key, value, ignorePresets, ctx);
    }
    ctx.steps.push({
      label: ownerName ?? OWN_SOURCE,
      via: [...viaChain],
      config: ownKeys,
    });
  }
}

async function expandNested(
  key: string,
  value: unknown,
  ignorePresets: string[],
  ctx: ExpandContext,
): Promise<unknown> {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const element of value) {
      out.push(isRecord(element) ? await expandNestedObject(element, ignorePresets, ctx) : element);
    }
    return out;
  }
  if (isRecord(value) && !UNRESOLVED_KEYS.includes(key)) {
    return expandNestedObject(value, ignorePresets, ctx);
  }
  return value;
}

/**
 * Expand an object below the root like Renovate does: its presets left to
 * right, then its own keys, each with nested objects expanded. Returns the
 * object itself when it has no `extends`, the single step when there is only
 * one (`mergeChildConfig({}, c)` is `c`), and otherwise a `NESTED_STEPS_KEY`
 * marker the merge folds. Presets that could not be resolved stay in
 * `extends`, so callers can tell the object is incomplete.
 */
async function expandNestedObject(
  obj: Record<string, unknown>,
  ignorePresets: string[],
  ctx: ExpandContext,
): Promise<Record<string, unknown>> {
  if (!("extends" in obj)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = await expandNested(k, v, ignorePresets, ctx);
    return out;
  }

  const outerSteps = ctx.steps;
  const unresolvedBefore = ctx.presetsUnresolved.length;
  const innerSteps: MergeStep[] = [];
  ctx.steps = innerSteps;
  ctx.nestedDepth += 1;
  try {
    await collectSteps(obj, null, [], ignorePresets, ctx);
  } finally {
    ctx.steps = outerSteps;
    ctx.nestedDepth -= 1;
  }
  const configs = innerSteps.map((s) => s.config);
  const leftover = ctx.presetsUnresolved
    .slice(unresolvedBefore)
    .filter((u) => !ctx.claimedUnresolved.has(u));
  for (const u of leftover) ctx.claimedUnresolved.add(u);
  if (leftover.length > 0) configs.push({ extends: leftover.map((u) => u.preset) });

  if (configs.length === 0) return {};
  if (configs.length === 1) return configs[0]!;
  return { [NESTED_STEPS_KEY]: configs };
}

type RemovedRedirect =
  | { kind: "none" }
  | { kind: "renamed"; target: string }
  | { kind: "removed" }
  | { kind: "cycle"; chain: string[] };

/**
 * Follow Renovate's `removedPresets` map on the exact raw entry (args included,
 * no trimming), repeatedly like Renovate's recursive lookup. A string value is a
 * rename, null means Renovate drops the preset. Bounded by a visited set.
 */
function followRemovedPresets(entry: string): RemovedRedirect {
  const lookup = (name: string): string | null | undefined =>
    Object.hasOwn(REMOVED_PRESETS, name) ? REMOVED_PRESETS[name] : undefined;
  const seen = [entry];
  let current = entry;
  for (;;) {
    const next = lookup(current);
    // Renovate treats an empty-string value as falsy, i.e. not a redirect.
    if (next === undefined || next === "") {
      return current === entry ? { kind: "none" } : { kind: "renamed", target: current };
    }
    if (next === null) {
      return { kind: "removed" };
    }
    if (seen.includes(next)) return { kind: "cycle", chain: [...seen, next] };
    seen.push(next);
    current = next;
  }
}

function recordTemplateWarnings(
  entry: string,
  suppliedArgs: number,
  missingArgs: Set<number>,
  unknownTemplates: Set<string>,
  warningsList: PresetWarning[],
): void {
  for (const idx of [...missingArgs].sort((a, b) => a - b)) {
    warningsList.push({
      preset: entry,
      message:
        `Preset references {{arg${idx}}} but only ${suppliedArgs} argument(s) were supplied; ` +
        `the placeholder was substituted with an empty string. Pass more arguments, ` +
        `e.g. "${entry.replace(/\([^)]*\)\s*$/, "")}(arg0, arg1, ...)".`,
    });
  }
  for (const token of [...unknownTemplates].sort()) {
    warningsList.push({
      preset: entry,
      message:
        `Preset uses template "{{${token}}}" which resolve_config does not expand ` +
        `(only positional {{argN}} is supported). The token was left verbatim; ` +
        `run dry_run for full-fidelity expansion via the Renovate CLI.`,
    });
  }
}

async function loadPresetBody(
  parsed: ParsedPreset,
  ctx: ExpandContext,
): Promise<Record<string, unknown> | null> {
  const unresolvedList = ctx.presetsUnresolved;
  if (parsed.unresolvableReason) {
    unresolvedList.push({ preset: parsed.original, reason: parsed.unresolvableReason });
    return null;
  }

  if (!parsed.source) {
    const preset = PRESETS[parsed.key];
    if (!preset) {
      unresolvedList.push({
        preset: parsed.original,
        reason: `Unknown built-in preset. Not present in the committed catalogue.`,
      });
      return null;
    }
    return preset.body;
  }

  // If a `platform` is configured, route `local>` presets through it — the
  // self-hosted case where the user's "local" presets actually live on their
  // private GitHub/GitLab/Gitea/Forgejo at `endpoint`, or on Bitbucket Cloud.
  const effective =
    parsed.source === "local" && ctx.platform
      ? { ...parsed, source: ctx.platform }
      : parsed;

  const classification = classifyExternalSource(effective.source!);
  if (!classification.fetchable) {
    const bareNote =
      parsed.source === "local" && !/^local>/i.test(parsed.original.trim())
        ? ` Renovate treats a prefix-less \`owner/repo\` entry as \`local>owner/repo\`.`
        : "";
    unresolvedList.push({
      preset: parsed.original,
      reason: classification.reason + bareNote,
    });
    return null;
  }

  if (!ctx.fetchExternal) {
    unresolvedList.push({
      preset: parsed.original,
      reason:
        "External preset (github>, gitlab>, gitea>, forgejo>, or local> routed via `platform`). Fetching requires network access and potentially credentials; pass externalPresets: true to enable.",
    });
    return null;
  }

  // Renovate routes only `local>` through the configured endpoint; the other
  // sources hard-code their public API.
  const result = await fetchExternalPreset(effective, {
    timeoutMs: ctx.timeoutMs,
    endpoint: parsed.source === "local" ? ctx.endpoint : undefined,
    fetchImpl: ctx.fetchImpl,
    cache: ctx.cache,
  });

  if (!result.ok) {
    unresolvedList.push({ preset: parsed.original, reason: result.reason });
    return null;
  }
  return result.body;
}

const SOURCE_PREFIX_RE = /^([a-z]+)>/i;
// Mirrors Renovate's own `<source>>` prefixes. `bitbucket` is a routing target
// for `local>` only, never a prefix — see `parseExternal`.
const KNOWN_SOURCES = new Set<ExternalSource>([
  "github",
  "gitlab",
  "gitea",
  "forgejo",
  "local",
  "npm",
]);

// Renovate's internal preset namespaces, verbatim from its parser
// (`config/presets/parse.ts`). It checks these before treating a
// slash-containing entry as `local>`, so e.g. `group:foo/bar` stays a built-in
// lookup. Hard-coded rather than derived from the catalogue: `compatibility`
// and `npm` have no presets but are still internal to the parser.
const BUILTIN_NAMESPACES = new Set([
  "abandonments",
  "compatibility",
  "config",
  "customManagers",
  "default",
  "docker",
  "global",
  "group",
  "helpers",
  "mergeConfidence",
  "monorepo",
  "npm",
  "packages",
  "preview",
  "replacements",
  "schedule",
  "security",
  "workarounds",
]);

/** True when Renovate would treat `entry` as a `local>` preset (prefixed or bare `owner/repo`). */
export function isLocalPreset(entry: string): boolean {
  // Renovate tests an unscoped `npm>` entry for `/` before stripping the prefix,
  // so `npm>foo/bar` is local there unless it names a built-in namespace.
  if (entry.startsWith("npm>") && !entry.startsWith("npm>@")) {
    const rest = entry.slice("npm>".length);
    return rest.includes("/") && !BUILTIN_NAMESPACES.has(rest.split(":", 1)[0]!);
  }
  return parsePreset(entry).source === "local";
}

export function parsePreset(raw: string): ParsedPreset {
  const original = raw;
  let rest = raw.trim();

  // Trailing "(arg1, arg2)"
  let args: string[] = [];
  const argMatch = /\(([^)]*)\)\s*$/.exec(rest);
  if (argMatch) {
    args = argMatch[1]!
      .split(",")
      .map((a) => a.trim())
      .filter((a) => a.length > 0);
    rest = rest.slice(0, argMatch.index).trim();
  }

  const srcMatch = SOURCE_PREFIX_RE.exec(rest);
  if (srcMatch) {
    return parseExternal(rest, original, args, srcMatch[1]!.toLowerCase());
  }

  // Entries without a `<source>>` prefix follow Renovate's preset parser for
  // the source split: relative path, then http(s) URL, then `:`-prefixed
  // built-in, then `@scope/pkg` npm, then anything else containing `/` (outside
  // a built-in namespace) as a `local>` preset. The rest deliberately differs:
  // any other `foo:bar` is looked up as a built-in (Renovate would try the npm
  // package `renovate-config-foo`), which gives a clearer typo message.
  if (/^\.{0,2}\//.test(rest)) {
    return {
      key: original,
      original,
      args,
      unresolvableReason:
        "Relative presets are not supported by resolve_config; run dry_run for full-fidelity resolution.",
    };
  }
  if (/^https?:\/\//i.test(rest)) {
    return {
      key: original,
      original,
      args,
      unresolvableReason:
        "URL (http) presets are not supported by resolve_config; run dry_run for full-fidelity resolution.",
    };
  }
  if (!rest.startsWith(":")) {
    if (rest.startsWith("@")) {
      return parseExternal(`npm>${rest}`, original, args, "npm");
    }
    if (rest.includes("/") && !BUILTIN_NAMESPACES.has(rest.split(":", 1)[0]!)) {
      return parseExternal(`local>${rest}`, original, args, "local");
    }
  }

  // Built-in: `:foo` is shorthand for `default:foo`.
  const key = rest.startsWith(":") ? `default${rest}` : rest;

  // Otherwise an entry with no `:` namespace is an npm preset.
  if (!key.includes(":")) {
    return {
      key: `npm>${key}`,
      original,
      args,
      source: "npm",
      repoPath: key,
    };
  }

  return { key, original, args };
}

function parseExternal(
  rest: string,
  original: string,
  args: string[],
  sourceRaw: string,
): ParsedPreset {
  // Renovate has no `bitbucket>` prefix: Bitbucket-hosted presets are `local>`
  // presets resolved through the bitbucket platform. Say so instead of the
  // generic "unknown source".
  if (sourceRaw === "bitbucket") {
    const spec = rest.slice(sourceRaw.length + 1);
    return {
      key: original,
      original,
      args,
      unresolvableReason: `bitbucket> is not a Renovate preset source. Reference the preset as \`local>${spec}\` and pass \`platform: "bitbucket"\` (plus \`endpoint\` for a non-default API base) to resolve_config with external fetching enabled.`,
    };
  }
  if (!KNOWN_SOURCES.has(sourceRaw as ExternalSource)) {
    return {
      key: original,
      original,
      args,
      unresolvableReason: `Unknown preset source: ${sourceRaw}`,
    };
  }
  const source = sourceRaw as ExternalSource;

  let spec = rest.slice(sourceRaw.length + 1);

  let ref: string | undefined;
  const hashIdx = spec.indexOf("#");
  if (hashIdx !== -1) {
    ref = spec.slice(hashIdx + 1);
    spec = spec.slice(0, hashIdx);
  }

  let subpath: string | undefined;
  const slashSlashIdx = spec.indexOf("//");
  if (slashSlashIdx !== -1) {
    subpath = spec.slice(slashSlashIdx + 2);
    spec = spec.slice(0, slashSlashIdx);
  }

  let presetName: string | undefined;
  const colonIdx = spec.indexOf(":");
  if (colonIdx !== -1) {
    presetName = spec.slice(colonIdx + 1);
    spec = spec.slice(0, colonIdx);
  }

  const repoPath = spec;
  let key = `${source}>${repoPath}`;
  if (presetName) key += `:${presetName}`;
  if (subpath) key += `//${subpath}`;
  if (ref) key += `#${ref}`;

  return { key, original, args, source, repoPath, presetName, subpath, ref };
}

interface ApplyArgsResult {
  value: unknown;
  /** Indices referenced by `{{argN}}` where N ≥ args.length. */
  missingArgs: Set<number>;
  /** Non-argN tokens (e.g. `{{packageRules}}`, block helpers) left verbatim. */
  unknownTemplates: Set<string>;
}

function applyArgs(value: unknown, args: string[]): ApplyArgsResult {
  const missingArgs = new Set<number>();
  const unknownTemplates = new Set<string>();
  const out = applyArgsInner(value, args, missingArgs, unknownTemplates);
  return { value: out, missingArgs, unknownTemplates };
}

const TEMPLATE_TOKEN_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const ARG_TOKEN_RE = /^arg(\d+)$/;

function applyArgsInner(
  value: unknown,
  args: string[],
  missingArgs: Set<number>,
  unknownTemplates: Set<string>,
): unknown {
  if (typeof value === "string") {
    return value.replace(TEMPLATE_TOKEN_RE, (match, inner: string) => {
      const argMatch = ARG_TOKEN_RE.exec(inner);
      if (argMatch) {
        const i = Number(argMatch[1]);
        if (i < args.length) return args[i]!;
        missingArgs.add(i);
        return "";
      }
      unknownTemplates.add(inner);
      return match;
    });
  }
  if (Array.isArray(value)) {
    return value.map((v) => applyArgsInner(v, args, missingArgs, unknownTemplates));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = applyArgsInner(v, args, missingArgs, unknownTemplates);
    }
    return out;
  }
  return value;
}

/** Fold nested-extends markers with the approximate merge (worker-unavailable fallback). */
export function materializeApproximate(config: Record<string, unknown>): Record<string, unknown> {
  return materializeNestedSteps(config, (list) =>
    list.reduce<Record<string, unknown>>((acc, c) => mergeConfig(acc, c), {}),
  ) as Record<string, unknown>;
}

/**
 * Merge two Renovate config objects. Rules:
 *   - arrays → concatenate (matches `packageRules`, `matchManagers`, etc.)
 *   - plain objects → recursive merge
 *   - everything else → `b` wins
 * Close enough to Renovate's `mergeChildConfig` for the purpose of showing a
 * user what their config resolves to; not bit-identical.
 */
function mergeConfig(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a };
  for (const [key, bVal] of Object.entries(b)) {
    const aVal = out[key];
    if (Array.isArray(aVal) && Array.isArray(bVal)) {
      out[key] = [...aVal, ...bVal];
    } else if (isRecord(aVal) && isRecord(bVal)) {
      out[key] = mergeConfig(aVal, bVal);
    } else {
      out[key] = bVal;
    }
  }
  return out;
}
