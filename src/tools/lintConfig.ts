import type { McpServer, ToolCallback } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { lintConfig, LINT_RULE_IDS } from "../lib/configLinter.js";
import { configRecord, pathString } from "../lib/inputLimits.js";
import { loadConfigFile, OFFLINE_READ_ONLY_ANNOTATIONS } from "../lib/toolInputs.js";
import { errorResult, structuredResult } from "../lib/toolResults.js";
import { z } from "zod";

const inputSchema = z.object({
  configPath: pathString(
    "Absolute path to a config file to lint (JSON, JSONC or JSON5)",
  ).optional(),
  configContent: configRecord("Inline config object to lint").optional(),
});

const outputSchema = z.object({
  clean: z.boolean(),
  findings: z.array(
    z.object({
      ruleId: z.enum(LINT_RULE_IDS),
      severity: z.enum(["error", "warn"]),
      path: z.string(),
      value: z.string(),
      message: z.string(),
      suggestion: z.string().optional(),
    }),
  ),
});

const handler: ToolCallback<typeof inputSchema, typeof outputSchema> = async ({
  configPath,
  configContent,
}) => {
  const loaded = await loadConfigFile({ configPath, configContent });
  if (!loaded.ok) return errorResult(loaded.error);

  const findings = lintConfig(loaded.config);
  return structuredResult({ clean: findings.length === 0, findings });
};

export function registerLintConfig(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "lint_config",
    {
      title: "Lint Renovate config for semantic footguns",
      annotations: OFFLINE_READ_ONLY_ANNOTATIONS,
      description:
        "Run a semantic lint pass over a Renovate config. Complements validate_config: schema validation catches structural bugs, this catches Renovate-specific footguns schema validation misses — 16 rules, e.g. malformed `/…/` regexes, unknown managers and datasources, deprecated keys, invalid schedules, inline secrets; see docs/tools.md#lint_config. Each finding includes a severity ('error' | 'warn'). Offline; does not shell out. Pass either configPath (file on disk, JSON, JSONC or JSON5) or configContent (inline object).",
      inputSchema,
      outputSchema,
    },
    handler,
  );
}
