import type { McpServer, ToolCallback } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { lintConfigWithRenovate, LINT_RULE_IDS } from "../lib/configLinter.js";
import { configRecord, pathString } from "../lib/inputLimits.js";
import { loadConfigFile, OFFLINE_READ_ONLY_ANNOTATIONS, stdioOnly, toolInput } from "../lib/toolInputs.js";
import { errorResult, structuredResult } from "../lib/toolResults.js";
import { z } from "zod";

const inputShape = (mode: ServerMode) => ({
  ...stdioOnly(mode, {
    configPath: pathString(
      "Absolute path to a config file to lint (JSON, JSONC or JSON5)",
    ).optional(),
  }),
  configContent: configRecord("Inline config object to lint").optional(),
});
// Types only: the registered schema is built per mode.
const inputSchema = z.object(inputShape(STDIO_MODE));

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
  warnings: z.array(z.string()).optional(),
});

const makeHandler =
  (mode: ServerMode): ToolCallback<typeof inputSchema, typeof outputSchema> =>
  async ({ configPath, configContent }) => {
    const loaded = await loadConfigFile({ configPath, configContent }, mode);
    if (!loaded.ok) return errorResult(loaded.error);

    const { findings, warnings } = await lintConfigWithRenovate(loaded.config);
    return structuredResult({
      clean: findings.length === 0,
      findings,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  };

export function registerLintConfig(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "lint_config",
    {
      title: "Lint Renovate config for semantic footguns",
      annotations: OFFLINE_READ_ONLY_ANNOTATIONS,
      description:
        mode.kind === "service"
          ? "Run a semantic lint pass over a Renovate config. Complements validate_config: schema validation catches structural bugs, this catches Renovate-specific footguns schema validation misses — 17 rules, e.g. malformed or uncompilable `/…/` regexes, unknown managers and datasources, deprecated keys, invalid schedules, inline secrets; see docs/tools.md#lint_config. Each finding includes a severity ('error' | 'warn'). Offline, no shell-out; Renovate checks schedules and regexes in a worker. Pass configContent (inline object)."
          : "Run a semantic lint pass over a Renovate config. Complements validate_config: schema validation catches structural bugs, this catches Renovate-specific footguns schema validation misses — 17 rules, e.g. malformed or uncompilable `/…/` regexes, unknown managers and datasources, deprecated keys, invalid schedules, inline secrets; see docs/tools.md#lint_config. Each finding includes a severity ('error' | 'warn'). Offline, no shell-out; Renovate checks schedules and regexes in a worker. Pass either configPath (file on disk, JSON, JSONC or JSON5) or configContent (inline object).",
      inputSchema: toolInput(mode, inputShape(mode)) as unknown as typeof inputSchema,
      outputSchema,
    },
    makeHandler(mode),
  );
}
