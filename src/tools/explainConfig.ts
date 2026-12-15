import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { explainConfig } from "../lib/configExplainer.js";
import { configRecord, endpointString, pathString } from "../lib/inputLimits.js";
import { FETCH_PLATFORMS } from "../lib/presetResolver.js";
import {
  hostTokensError,
  loadConfigSource,
  MERGE_PREVIEW_DISCLAIMER,
  EXPLAIN_CONFIG_FAITHFUL_DISCLAIMER,
  NETWORK_READ_ONLY_ANNOTATIONS,
} from "../lib/toolInputs.js";

export function registerExplainConfig(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "explain_config",
    {
      title: "Explain which preset set each field",
      annotations: NETWORK_READ_ONLY_ANNOTATIONS,
      description:
        "Inverse of resolve_config: walk the same preset tree, but annotate every leaf field with the chain of presets that touched it. Each leaf in `explanation` carries `{ value, setBy }` where `setBy` lists every contribution in merge order — last entry wins for scalars and overwritten (non-mergeable) arrays; for mergeable arrays each entry adds its own slice. The `<own>` source means the value came from the user's input config (siblings of `extends`); other sources are preset references as written in `extends`. Use this to trace surprises like \"why is `prCreation` set to 'not-pending'?\". Pure analysis: same offline-by-default behaviour as resolve_config, plus the same `externalPresets` / `endpoint` / `platform` opt-ins. Pass `repoPath` (reads the repo's config) or `configContent` (an inline config). For full-fidelity output, run dry_run instead.",
      inputSchema: z.object({
        repoPath: pathString(
          "Absolute path to the repository root. The tool will locate the repo's renovate config automatically.",
        ).optional(),
        configContent: configRecord(
          "Inline config object to explain — use instead of repoPath.",
        ).optional(),
        externalPresets: z
          .boolean()
          .optional()
          .describe(
            "When true, fetch external presets (github>, gitlab>, gitea>, forgejo>) over HTTPS — same credentials and behaviour as resolve_config. Default false.",
          ),
        endpoint: endpointString(
          "API base URL that `local>` presets are fetched from (with `platform`); does not reroute github>/gitlab>/gitea>/forgejo> — same semantics as resolve_config.",
        ).optional(),
        platform: z
          .enum(FETCH_PLATFORMS)
          .optional()
          .describe(
            "The platform `local>` presets live on — same semantics as resolve_config (routes only; never moves a token).",
          ),
      }),
    },
    async ({ repoPath, configContent, externalPresets, endpoint, platform }) => {
      const src = await loadConfigSource({ repoPath, configContent });
      if ("error" in src) return { isError: true, content: [{ type: "text", text: src.error }] };
      const tokensError = hostTokensError(externalPresets);
      if (tokensError) return { isError: true, content: [{ type: "text", text: tokensError }] };

      const {
        explanation,
        presetsResolved,
        presetsUnresolved,
        warnings,
        mergeQuality,
      } = await explainConfig(src.config, {
        fetchExternal: externalPresets ?? false,
        endpoint,
        platform,
      });

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...(src.path ? { path: src.path } : {}),
                explanation,
                mergeQuality,
                disclaimer:
                  mergeQuality === "faithful"
                    ? EXPLAIN_CONFIG_FAITHFUL_DISCLAIMER
                    : MERGE_PREVIEW_DISCLAIMER,
                presetsResolved,
                presetsUnresolved,
                warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
