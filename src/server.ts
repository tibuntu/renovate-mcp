import { McpServer } from "@modelcontextprotocol/server";
import { registerCheckSetup } from "./tools/checkSetup.js";
import { registerReadConfig } from "./tools/readConfig.js";
import { registerValidateConfig } from "./tools/validateConfig.js";
import { registerLintConfig } from "./tools/lintConfig.js";
import { registerResolveConfig } from "./tools/resolveConfig.js";
import { registerExplainConfig } from "./tools/explainConfig.js";
import { registerResolveConfigDiff } from "./tools/resolveConfigDiff.js";
import { registerSuggestPresets } from "./tools/suggestPresets.js";
import { registerPreviewCustomManager } from "./tools/previewCustomManager.js";
import { registerDryRun } from "./tools/dryRun.js";
import { registerDryRunDiff } from "./tools/dryRunDiff.js";
import { registerTestPackageRules } from "./tools/testPackageRules.js";
import { registerAnnotateDryRun } from "./tools/annotateDryRun.js";
import { registerExplainDependency } from "./tools/explainDependency.js";
import { registerExplainSchedule } from "./tools/explainSchedule.js";
import { registerExplainPaths } from "./tools/explainPaths.js";
import { registerWriteConfig } from "./tools/writeConfig.js";
import { registerMigrateConfig } from "./tools/migrateConfig.js";
import { registerGetVersion } from "./tools/getVersion.js";
import { registerPresetResources } from "./resources/presets.js";
import { registerOptionResources } from "./resources/options.js";
import { registerWorkflowPrompts } from "./prompts/workflows.js";
import { logToolCall } from "./lib/log.js";
import { repoNameError } from "./lib/repoFetch.js";
import type { ServerMode } from "./lib/serverMode.js";
import { startupBanner, type SetupStatus } from "./lib/setupCheck.js";
import { SERVER_VERSION } from "./lib/version.js";

const STDIO_LINES = [
  "Design and debug Renovate configurations interactively.",
  "",
  "Workflow:",
  "  1. read_config            — inspect the current config in a repo",
  "  2. suggest_presets        — go from a natural-language intent to candidate built-in/local presets + an unvalidated draft skeleton (offline); then validate_config + lint_config",
  "  3. resolve_config         — expand built-in presets to see what a config actually becomes (offline)",
  "  4. explain_config         — inverse of resolve_config: trace which preset set each field (offline)",
  "  5. resolve_config_diff    — offline structural diff of two resolved configs (changed fields + array/packageRules set diffs); use this over dry_run_diff for config refactors, especially when registries are unreachable",
  "  6. test_package_rules     — offline what-if: which packageRules match a hypothetical dependency, which matcher decided each, and what each contributes (debug \"why didn't my rule match?\")",
  "  7. preview_custom_manager — iterate on a regex-based customManagers entry; shows file/line hits and extracted deps",
  "  8. validate_config        — check a proposed config against Renovate's schema",
  "  9. lint_config            — semantic lint pass: catches Renovate-specific footguns schema validation misses (e.g. malformed /…/ regex patterns)",
  " 10. dry_run                — preview what Renovate would actually do (no PRs)",
  " 11. dry_run_diff           — semantic diff between two dry_run reports (added/removed/changed updates)",
  " 12. annotate_dry_run       — attribute each proposed update in a dry_run report to the packageRules that caused it (and flag rules that never matched)",
  " 13. explain_dependency     — why was/wasn't a given dependency updated: skipReason, updates, warnings and matched rules, read from a dry_run report (offline)",
  " 14. explain_schedule       — when will a `schedule` actually run: active-now plus the next windows in UTC and the config's timezone, or Renovate's own invalid-schedule message (offline)",
  " 15. explain_paths          — which files Renovate scans under includePaths / ignorePaths (presets included), with dead patterns, substring-only ignorePaths surprises and per-rule matchFileNames counts (offline)",
  " 16. migrate_config         — apply Renovate's built-in migrations (deprecated keys → current schema) and return the migrated config",
  " 17. write_config           — save the agreed-upon config (validates first)",
  "",
  "Before the first repo-touching tool call in a session (read_config, resolve_config, dry_run, write_config, …), call check_setup with the same repoPath. It surfaces token / endpoint / connectivity problems up front (e.g. \"set GITHUB_TOKEN or github-actions deps will be skipped\") instead of waiting for dry_run to fail. Skip if the user has already confirmed setup or is doing offline-only work that doesn't depend on git origin or registries.",
  "If any tool fails unexpectedly, call check_setup to diagnose CLI availability.",
  "Built-in preset reference: renovate://presets (namespace index), renovate://presets/{namespace} (one namespace), renovate://preset/{name} (one preset's expanded JSON).",
  "Config option reference: renovate://options (index of all config options), renovate://option/{name} (one option's full definition). Manager names: renovate://managers. Datasource ids: renovate://datasources.",
];

const BASE_INSTRUCTIONS = STDIO_LINES.join("\n");

const SERVICE_REPO =
  "Name a repository as `repo` (`owner/repo` on the service's platform, optional `ref`); it is fetched for the call and discarded.";
const SERVICE_NOTICE = `This is a shared, read-only service. ${SERVICE_REPO} The service cannot write files: give the final, validated config to the user to commit.`;
const SERVICE_WRITE_NOTICE = `This is a shared service. ${SERVICE_REPO} It writes to no branch but its own: write_config proposes the final config as a pull request (merge request) from a branch the service names, and a later call updates that open request instead of opening a second one. Call it only after the user has explicitly confirmed the config, and give them the URL it returns.`;
const SERVICE_WRITE_STEP = " 17. write_config           — open or update a pull request with the agreed-upon config (validates first)";
const SERVICE_CHECK_SETUP =
  "Before the first repo-touching tool call in a session (read_config, resolve_config, dry_run, …), call check_setup with the same `repo`. It reports the service's platform, clone host, allowlist and token state up front (e.g. \"No token is set for github.com: only public repositories can be fetched.\") instead of waiting for a fetch to fail. `allowed` there is the allowlist's answer only: when a repository cannot be fetched, call check_setup again with `probe: true` to see whether the service's token can read it. Skip if the user has already confirmed setup or is doing offline-only work.";

// ponytail: derived from the stdio lines so the two lists cannot drift; the
// step-17 line is the only one dropped (reworded when the service can open pull
// requests), the check_setup paragraph the only one swapped.
const serviceInstructions = (canWrite: boolean) =>
  STDIO_LINES.flatMap((l) =>
    !l.includes("write_config")
      ? [l]
      : l.startsWith("Before the first")
        ? [canWrite ? SERVICE_WRITE_NOTICE : SERVICE_NOTICE, "", SERVICE_CHECK_SETUP]
        : canWrite
          ? [SERVICE_WRITE_STEP]
          : [],
  ).join("\n");

type Handler = (...args: unknown[]) => unknown;

/**
 * Service mode: every tool handler registered from here on writes one stderr
 * line after it settles. Only the tool name, a `repo` that passes
 * `repoNameError`, the duration and the outcome are logged — never input content.
 * Calls the SDK rejects before the handler (schema validation) are not logged.
 */
function logToolCalls(server: McpServer): void {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, handler: Handler) => unknown;
  (server as { registerTool: unknown }).registerTool = (name: string, config: unknown, handler: Handler) =>
    register(name, config, async (...args: unknown[]) => {
      const start = performance.now();
      const raw = (args[0] as { repo?: unknown } | undefined)?.repo;
      const repo = typeof raw === "string" && repoNameError(raw) === null ? raw : undefined;
      let outcome: "ok" | "error" | "threw" = "threw";
      try {
        const result = await handler(...args);
        outcome = (result as { isError?: boolean } | undefined)?.isError ? "error" : "ok";
        return result;
      } finally {
        logToolCall(name, repo, Math.round(performance.now() - start), outcome);
      }
    });
}

export function buildServer(mode: ServerMode, setup: SetupStatus): McpServer {
  // `RENOVATE_MCP_REQUIRE_CLI=false` is the opt-out for users who have
  // consciously chosen the offline subset and don't want the startup notice.
  const requireCliRaw = process.env.RENOVATE_MCP_REQUIRE_CLI?.trim().toLowerCase();
  const suppressBanner = requireCliRaw === "false" || requireCliRaw === "0";

  const service = mode.kind === "service";
  // Service startup already refused a broken install: no banner there.
  const banner = suppressBanner || service ? null : startupBanner(setup);
  const instructions = service
    ? serviceInstructions(mode.service.config.write !== undefined)
    : banner
      ? [BASE_INSTRUCTIONS, "", banner].join("\n")
      : BASE_INSTRUCTIONS;

  const server = new McpServer({ name: "renovate-mcp", version: SERVER_VERSION }, { instructions });
  if (service) logToolCalls(server);

  registerCheckSetup(server, mode);
  registerReadConfig(server, mode);
  registerResolveConfig(server, mode);
  registerExplainConfig(server, mode);
  registerResolveConfigDiff(server, mode);
  registerSuggestPresets(server, mode);
  registerPreviewCustomManager(server, mode);
  registerValidateConfig(server, mode);
  registerLintConfig(server, mode);
  registerDryRun(server, mode);
  registerDryRunDiff(server, mode);
  registerTestPackageRules(server, mode);
  registerAnnotateDryRun(server, mode);
  registerExplainDependency(server, mode);
  registerExplainSchedule(server, mode);
  registerExplainPaths(server, mode);
  registerMigrateConfig(server, mode);
  // Service mode: registers nothing unless the service holds a write token (ADR-0012).
  registerWriteConfig(server, mode);
  registerGetVersion(server, mode);
  registerPresetResources(server, mode);
  registerOptionResources(server, mode);
  registerWorkflowPrompts(server, mode);
  return server;
}
