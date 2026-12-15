import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { FETCH_PLATFORMS, resolveConfig, type ResolveResult } from "../lib/presetResolver.js";
import { diffResolvedConfigs } from "../lib/resolveConfigDiff.js";
import { configRecord, endpointString, pathString } from "../lib/inputLimits.js";
import {
  hostTokensError,
  NETWORK_READ_ONLY_ANNOTATIONS,
  repoFields,
  stdioOnly,
  toolInput,
  withConfigSource,
  type RepoInput,
} from "../lib/toolInputs.js";

function sideSchema(mode: ServerMode) {
  const service = mode.kind === "service";
  return toolInput(mode, {
    ...repoFields(
      mode,
      service
        ? "Repository (`owner/repo`) whose renovate config is located automatically."
        : "Absolute path to the repository root. The tool locates the repo's renovate config automatically.",
      { optional: true },
    ),
    configContent: configRecord(
      service
        ? "Inline config object to resolve — use instead of repo."
        : "Inline config object to resolve — use instead of repoPath.",
    ).optional(),
  }).describe(service ? "One side of the diff: pass repo OR configContent." : "One side of the diff: pass repoPath OR configContent.");
}

type Side = RepoInput & { configContent?: Record<string, unknown> };

async function resolveSide(
  mode: ServerMode,
  label: "before" | "after",
  input: Side,
  signal: AbortSignal | undefined,
  options: Parameters<typeof resolveConfig>[1],
): Promise<
  | { ok: true; result: ResolveResult; path?: string }
  | { ok: false; error: string }
> {
  let out: { ok: true; result: ResolveResult; path?: string } | { ok: false; error: string } | undefined;
  const r = await withConfigSource(mode, input, signal, async (src) => {
    out = { ok: true, result: await resolveConfig(src.config, options), path: src.path };
    return { content: [] };
  });
  // The body only runs on success; otherwise `r` is the source error.
  if (!out) return { ok: false, error: `${label}: ${r.content.map((c) => ("text" in c ? c.text : "")).join("")}` };
  return out;
}

const SERVICE_DESCRIPTION =
  "Compute a structural diff between two *fully-resolved* Renovate configs — the `before` and `after` of a config refactor — entirely offline. This is the resolve-level counterpart to `dry_run_diff`: where `dry_run_diff` shows how the *proposed PRs* change (and collapses to a vacuous 0-vs-0 when the environment can't reach registries), this answers \"does the new config produce the same effective settings as the old one, modulo the intended changes?\". Each side accepts `repo` (an `owner/repo` on this service's allowlist, fetched at `ref` or its default branch; its config is located automatically) OR `configContent` (an inline config object); both sides are resolved with `resolve_config`'s preset expansion + faithful merge. Non-array top-level keys are deep-compared and reported with before/after values; array-valued top-level keys (`packageRules`, `customManagers`, `matchManagers`, …) get an order-insensitive set diff (members only in `before` are `removed`, only in `after` are `added` — a tweaked rule shows as one of each). The `externalPresets` knob applies to both sides. Returns a structured diff (`summary`, `fieldChanges`, `arrayChanges`) plus a human-readable `text` rendering and per-side `resolution` metadata (`mergeQuality`, `presetsUnresolved`, `warnings`).";

export function registerResolveConfigDiff(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "resolve_config_diff",
    {
      title: "Diff two resolved Renovate configs",
      annotations: NETWORK_READ_ONLY_ANNOTATIONS,
      description:
        mode.kind === "service"
          ? SERVICE_DESCRIPTION
          : "Compute a structural diff between two *fully-resolved* Renovate configs — the `before` and `after` of a config refactor — entirely offline. This is the resolve-level counterpart to `dry_run_diff`: where `dry_run_diff` shows how the *proposed PRs* change (and collapses to a vacuous 0-vs-0 when the environment can't reach registries), this answers \"does the new config produce the same effective settings as the old one, modulo the intended changes?\". Each side accepts `repoPath` (locates the repo's config) OR `configContent` (an inline config object); both sides are resolved with `resolve_config`'s preset expansion + faithful merge. Non-array top-level keys are deep-compared and reported with before/after values; array-valued top-level keys (`packageRules`, `customManagers`, `matchManagers`, …) get an order-insensitive set diff (members only in `before` are `removed`, only in `after` are `added` — a tweaked rule shows as one of each). Shared `externalPresets` / `endpoint` / `platform` knobs apply to both sides. Returns a structured diff (`summary`, `fieldChanges`, `arrayChanges`) plus a human-readable `text` rendering and per-side `resolution` metadata (`mergeQuality`, `presetsUnresolved`, `warnings`).",
      inputSchema: toolInput(mode, {
        before: sideSchema(mode),
        after: sideSchema(mode),
        externalPresets: z
          .boolean()
          .optional()
          .describe(
            "When true, fetch external presets (github>, gitlab>, gitea>, forgejo>) over HTTPS for BOTH sides. Tokens are host-scoped as in resolve_config: each platform's token goes only to its own host, RENOVATE_TOKEN only to the RENOVATE_PLATFORM / RENOVATE_ENDPOINT host. Default false (fully offline).",
          ),
        ...stdioOnly(mode, {
        endpoint: endpointString(
          "API base URL that `local>` presets are fetched from (with `platform`), applied to both sides — e.g. https://gitlab.example.com/api/v4. Does not reroute github>/gitlab>/gitea>/forgejo>.",
        ).optional(),
        platform: z
          .enum(FETCH_PLATFORMS)
          .optional()
          .describe(
            "The platform `local>` presets live on, applied to both sides: `local>owner/repo` is fetched as `<platform>>owner/repo`. Routes only; never moves a token.",
          ),
        }),
      }),
    },
    async ({ before, after, externalPresets, endpoint, platform }, ctx) => {
      const tokensError = hostTokensError(externalPresets);
      if (tokensError) return { isError: true, content: [{ type: "text", text: tokensError }] };
      const options = { fetchExternal: externalPresets ?? false, endpoint, platform };
      const [beforeRes, afterRes] = await Promise.all([
        resolveSide(mode, "before", before, ctx?.mcpReq.signal, options),
        resolveSide(mode, "after", after, ctx?.mcpReq.signal, options),
      ]);

      if (!beforeRes.ok) {
        return { isError: true, content: [{ type: "text", text: beforeRes.error }] };
      }
      if (!afterRes.ok) {
        return { isError: true, content: [{ type: "text", text: afterRes.error }] };
      }

      const diff = diffResolvedConfigs(beforeRes.result.resolved, afterRes.result.resolved);

      const resolution = {
        before: sideMeta(beforeRes.result, beforeRes.path),
        after: sideMeta(afterRes.result, afterRes.path),
      };

      const advisory = degradedAdvisory(beforeRes.result, afterRes.result);
      const text = advisory ? `${advisory}\n\n${diff.text}` : diff.text;

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ ...diff, text, resolution }, null, 2),
          },
        ],
      };
    },
  );
}

function sideMeta(result: ResolveResult, path?: string) {
  return {
    ...(path ? { path } : {}),
    mergeQuality: result.mergeQuality,
    presetsUnresolved: result.presetsUnresolved,
    warnings: result.warnings,
  };
}

function degradedAdvisory(before: ResolveResult, after: ResolveResult): string | null {
  const notes: string[] = [];
  if (before.mergeQuality === "preview" || after.mergeQuality === "preview") {
    notes.push(
      "one or both sides used the approximate in-process merge (mergeQuality: \"preview\") — the diff may not be authoritative",
    );
  }
  if (before.presetsUnresolved.length > 0 || after.presetsUnresolved.length > 0) {
    notes.push(
      "one or both sides have unresolved presets — fields they would contribute are absent from this diff (see resolution.presetsUnresolved)",
    );
  }
  return notes.length > 0 ? `⚠ ${notes.join("; ")}.` : null;
}
