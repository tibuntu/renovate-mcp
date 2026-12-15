import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { configRecord, endpointString, pathString } from "../lib/inputLimits.js";
import { DEFAULT_MAX_FILES, explainPaths } from "../lib/pathSelection.js";
import { FETCH_PLATFORMS } from "../lib/presetResolver.js";
import { locateConfig } from "../lib/configLocations.js";
import {
  hostTokensError,
  MERGE_PREVIEW_DISCLAIMER,
  NETWORK_READ_ONLY_ANNOTATIONS,
  NO_CONFIG_FOUND,
  repoFields,
  stdioOnly,
  toolInput,
  withRepo,
} from "../lib/toolInputs.js";

const EXPLAIN_PATHS_DISCLAIMER =
  "Files are listed the way Renovate's local platform does (`git ls-files`, else a full walk) and filtered with a mirror of Renovate's own getIncludedFiles / filterIgnoredFiles; the config is resolved with Renovate's mergeChildConfig. Remote platforms list the base branch's committed tree, so uncommitted files may differ. Built-in managers' own managerFilePatterns are not applied — run dry_run with dryRunMode \"extract\" for the files each manager actually extracts.";

const SERVICE_DESCRIPTION =
  "Offline: resolve the repo's config (presets included, so hidden ignorePaths like `:ignoreModulesAndTests` from config:recommended show up), list the repo's files the way Renovate does (`git ls-files`), and apply Renovate's includePaths → ignorePaths filter. Returns every pattern with the preset or `<own>` config that set it, how many files it matched and a sample; `deadPatterns` (user-owned patterns matching no file, including packageRules[].matchFileNames entries); `substringOnlyHits` (files dropped only because an ignorePaths entry is a substring of the path, e.g. `test` dropping `src/latest/package.json`, with the glob that was probably meant); per-rule matchFileNames counts against the kept files; and a summary. Pass `configContent` to try a config other than the repo's own. Same `externalPresets` opt-in as resolve_config.";

export function registerExplainPaths(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "explain_paths",
    {
      title: "Explain which files Renovate scans",
      annotations: NETWORK_READ_ONLY_ANNOTATIONS,
      description:
        mode.kind === "service"
          ? SERVICE_DESCRIPTION
          : "Offline: resolve the repo's config (presets included, so hidden ignorePaths like `:ignoreModulesAndTests` from config:recommended show up), list the repo's files the way Renovate does (`git ls-files`), and apply Renovate's includePaths → ignorePaths filter. Returns every pattern with the preset or `<own>` config that set it, how many files it matched and a sample; `deadPatterns` (user-owned patterns matching no file, including packageRules[].matchFileNames entries); `substringOnlyHits` (files dropped only because an ignorePaths entry is a substring of the path, e.g. `test` dropping `src/latest/package.json`, with the glob that was probably meant); per-rule matchFileNames counts against the kept files; and a summary. Pass `configContent` to try a config other than the repo's own. Same `externalPresets` / `endpoint` / `platform` opt-ins as resolve_config.",
      inputSchema: toolInput(mode, {
        ...repoFields(
          mode,
          mode.kind === "service"
            ? "Repository (`owner/repo`) whose files are evaluated."
            : "Absolute path to the repository root whose files are evaluated.",
        ),
        configContent: configRecord(
          "Inline config to evaluate instead of the repo's own config file.",
        ).optional(),
        externalPresets: z
          .boolean()
          .optional()
          .describe("When true, fetch external presets (github>, gitlab>, gitea>, forgejo>) over HTTPS — same as resolve_config. Default false."),
        ...stdioOnly(mode, {
          endpoint: endpointString("API base URL that `local>` presets are fetched from (with `platform`) — same semantics as resolve_config.").optional(),
          platform: z
            .enum(FETCH_PLATFORMS)
            .optional()
            .describe("The platform `local>` presets live on — same semantics as resolve_config (routes only; never moves a token)."),
        }),
        maxFiles: z
          .number()
          .int()
          .min(1)
          .max(1_000_000)
          .optional()
          .describe(`Cap on the number of listed files evaluated (default ${DEFAULT_MAX_FILES}); truncation is reported.`),
      }),
    },
    async (input, ctx) =>
      withRepo(mode, input, ctx?.mcpReq.signal, async (dir, label) => {
      const { configContent, externalPresets, endpoint, platform, maxFiles } = input;
      let src: { config: Record<string, unknown>; path?: string };
      if (configContent !== undefined) {
        src = { config: configContent };
      } else {
        const located = await locateConfig(dir);
        if (!located) return { isError: true, content: [{ type: "text", text: `${NO_CONFIG_FOUND} in ${label}.` }] };
        src = { config: located.config, path: located.relPath };
      }
      const tokensError = hostTokensError(externalPresets);
      if (tokensError) return { isError: true, content: [{ type: "text", text: tokensError }] };

      const result = await explainPaths(dir, src.config, {
        fetchExternal: externalPresets ?? false,
        endpoint,
        platform,
        maxFiles,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...(src.path ? { path: src.path } : {}),
                ...result,
                disclaimer:
                  result.mergeQuality === "faithful" ? EXPLAIN_PATHS_DISCLAIMER : MERGE_PREVIEW_DISCLAIMER,
              },
              null,
              2,
            ),
          },
        ],
      };
      }),
  );
}
