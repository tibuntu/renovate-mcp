import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { collectReportUpgrades, extractReport, identityKey } from "../lib/dryRunDiff.js";
import { resolveReportInput } from "../lib/reportInput.js";
import {
  analyzePackageRules,
  MATCHER_META,
  resolvePackageRules,
  toMatchedRule,
} from "../lib/packageRulesAnalysis.js";
import { configRecord, endpointString, pathString, reportRecord } from "../lib/inputLimits.js";
import { FETCH_PLATFORMS } from "../lib/presetResolver.js";
import {
  hostTokensError,
  MATCH_PREVIEW_DISCLAIMER,
  ANNOTATE_DRY_RUN_FAITHFUL_DISCLAIMER,
  NETWORK_READ_ONLY_ANNOTATIONS,
  repoFields,
  stdioOnly,
  toolInput,
  withConfigSource,
} from "../lib/toolInputs.js";

// Matcher-relevant fields we try to lift off each report upgrade entry.
const CONTEXT_FIELDS = [
  "depName", "packageName", "datasource", "manager", "depType", "depTypes",
  "currentValue", "currentVersion", "lockedVersion", "versioning", "packageFile",
  "lockFiles", "categories", "sourceUrl", "updateType", "newValue", "newVersion",
  "currentVersionTimestamp", "registryUrls", "baseBranch", "repository", "isBump",
] as const;

interface UpdateEntry {
  display: {
    manager: string;
    packageFile: string;
    depName: string;
    currentVersion?: unknown;
    newVersion?: unknown;
    updateType?: unknown;
    /** The owning branch's Renovate verdict, when the report records one (real bot runs only). */
    branchResult?: string;
    prBlockedBy?: string;
  };
  context: Record<string, unknown>;
}

/** Walk the report's upgrades (see `collectReportUpgrades`) and lift matcher-relevant facts. */
function collectUpdateEntries(report: unknown): UpdateEntry[] {
  const out: UpdateEntry[] = [];
  for (const { upgrade: u, branch } of collectReportUpgrades(report)) {
    const manager = typeof u.manager === "string" ? u.manager : "";
    const depName = typeof u.depName === "string" ? u.depName : "";
    if (!manager || !depName) continue;
    const packageFile = typeof u.packageFile === "string" ? u.packageFile : "";

    const context: Record<string, unknown> = {};
    for (const field of CONTEXT_FIELDS) {
      if (u[field] !== undefined) context[field] = u[field];
    }

    out.push({
      display: {
        manager,
        packageFile,
        depName,
        currentVersion: u.currentVersion ?? u.currentValue,
        newVersion: u.newVersion ?? u.newValue,
        updateType: u.updateType,
        ...(branch && typeof branch.result === "string" ? { branchResult: branch.result } : {}),
        ...(branch && typeof branch.prBlockedBy === "string" ? { prBlockedBy: branch.prBlockedBy } : {}),
      },
      context,
    });
  }
  return out;
}

export function registerAnnotateDryRun(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "annotate_dry_run",
    {
      title: "Attribute dry_run updates to packageRules",
      annotations: NETWORK_READ_ONLY_ANNOTATIONS,
      description:
        mode.kind === "service"
          ? "Given a `dry_run` report and a config, attribute EACH proposed update to the `packageRules` that matched it — answering \"which of my rules produced these updates?\". Stateless and offline: run `dry_run` first, then pass its report here (inline `report`) plus a config source (`repo` or `configContent`). Each update is matched with Renovate's REAL matchers in a worker thread against the facts present in the report; fields the report doesn't carry (e.g. datasource, depType) are reported under each update's `unevaluatable` and aggregated in `fieldGaps` rather than silently treated as non-matches. `rulesNeverMatched` flags likely-dead rules. Deprecated matcher keys are warned about — run migrate_config first. Run dry_run for full-fidelity confirmation."
          : "Given a `dry_run` report and a config, attribute EACH proposed update to the `packageRules` that matched it — answering \"which of my rules produced these updates?\". Stateless and offline: run `dry_run` first, then pass its report here (inline `report`, `reportPath`, or `logPath` — a Renovate JSON-lines debug log from a real bot run; same shapes as `dry_run_diff`) plus a config source (`repoPath` or `configContent`). Each update is matched with Renovate's REAL matchers in a worker thread against the facts present in the report; fields the report doesn't carry (e.g. datasource, depType) are reported under each update's `unevaluatable` and aggregated in `fieldGaps` rather than silently treated as non-matches. `rulesNeverMatched` flags likely-dead rules. Deprecated matcher keys are warned about — run migrate_config first. Run dry_run for full-fidelity confirmation.",
      inputSchema: toolInput(mode, {
        report: reportRecord(
          mode.kind === "service"
            ? "A Renovate dry-run report — the raw report (`{ repositories }`) or a full `dry_run` summary (`{ report }`); the tool unwraps `report` automatically."
            : "A Renovate dry-run report — the raw report (`{ repositories }`) or a full `dry_run` summary (`{ report }`); the tool unwraps `report` automatically. Use instead of reportPath.",
        ).optional(),
        ...stdioOnly(mode, {
          reportPath: pathString(
            "Absolute path to a JSON file containing the report (pair with `dry_run`'s reportOutputPath). Use instead of report.",
          ).optional(),
          logPath: pathString(
            "Absolute path to a Renovate JSON-lines debug log from a real run (`LOG_LEVEL=debug LOG_FORMAT=json`), read as a report. Use instead of report / reportPath.",
          ).optional(),
        }),
        ...repoFields(
          mode,
          mode.kind === "service"
            ? "Repository (`owner/repo`); the tool locates and expands its renovate config to get the packageRules. Use instead of configContent."
            : "Absolute path to the repository root; the tool locates and expands its renovate config to get the packageRules. Use instead of configContent.",
          { optional: true },
        ),
        configContent: configRecord(
          mode.kind === "service"
            ? "Inline config object whose packageRules to attribute against. Use instead of repo."
            : "Inline config object whose packageRules to attribute against. Use instead of repoPath.",
        ).optional(),
        externalPresets: z
          .boolean()
          .optional()
          .describe(
            "When true, fetch external presets (github>, gitlab>, gitea>, forgejo>) so their packageRules are included — same semantics as resolve_config. Default false.",
          ),
        ...stdioOnly(mode, {
          endpoint: endpointString(
            "API base URL that `local>` presets are fetched from (with `platform`) — same semantics as resolve_config.",
          ).optional(),
          platform: z
            .enum(FETCH_PLATFORMS)
            .optional()
            .describe("The platform `local>` presets live on — same semantics as resolve_config (routes only; never moves a token)."),
        }),
      }),
    },
    async (args, ctx) => {
      const { report, reportPath, logPath, externalPresets, endpoint, platform } = args;
      const input = await resolveReportInput({ report, reportPath, logPath }, { followPointers: mode.kind === "stdio" });
      if (!input.ok) return { isError: true, content: [{ type: "text", text: input.error }] };
      const reportValue = input.value;
      const reportSource = input.source;

      // Resolve the config's effective packageRules.
      return withConfigSource(mode, args, ctx?.mcpReq.signal, async (src) => {
      const tokensError = hostTokensError(externalPresets);
      if (tokensError) return { isError: true, content: [{ type: "text", text: tokensError }] };
      const { packageRules, warnings: presetWarnings } = await resolvePackageRules(src.config, {
        fetchExternal: externalPresets ?? false,
        endpoint,
        platform,
      });

      // Collect + dedup updates (a dep can appear in multiple branches).
      const entriesRaw = collectUpdateEntries(extractReport(reportValue));
      const seen = new Set<string>();
      const entries: UpdateEntry[] = [];
      for (const e of entriesRaw) {
        const key = `${identityKey(e.display)}\u0000${String(e.display.updateType ?? "")}\u0000${String(e.display.newVersion ?? "")}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(e);
      }

      const analysis = await analyzePackageRules(
        packageRules,
        entries.map((e) => e.context),
      );

      const matchedIndices = new Set<number>();
      const annotations = entries.map((entry, i) => {
        const ruleAnalysis = analysis.contexts[i]?.rules ?? [];
        const matchedRules = ruleAnalysis
          .filter((r) => r.matched)
          .map((r) => {
            matchedIndices.add(r.index);
            return toMatchedRule(r);
          });
        const unevaluatable = ruleAnalysis.flatMap((r) =>
          r.unevaluatable.map((u) => ({ ruleIndex: r.index, ...u })),
        );
        return { ...entry.display, matchedRules, unevaluatable };
      });

      const rulesNeverMatched = packageRules
        .map((_, i) => i)
        .filter((i) => !matchedIndices.has(i));

      // fieldGaps: context fields referenced by the rules' matchers that no
      // update in the report carried — the report shape didn't supply them.
      const presentFields = new Set<string>();
      for (const e of entries) for (const f of Object.keys(e.context)) presentFields.add(f);
      const usedFields = new Set<string>();
      const metaByKey = new Map(Object.values(MATCHER_META).map((m) => [m.key, m]));
      for (const rule of packageRules) {
        for (const key of Object.keys(rule)) {
          const meta = metaByKey.get(key);
          if (meta) for (const f of meta.requiredAnyOf) usedFields.add(f);
        }
      }
      const fieldGaps = [...usedFields].filter((f) => !presentFields.has(f)).sort();

      const warnings = [...analysis.warnings, ...presetWarnings];
      if (packageRules.length === 0) warnings.push("The resolved config has no packageRules.");
      if (entries.length === 0) warnings.push("The report contained no proposed updates to annotate.");

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...(src.path ? { configPath: src.path } : {}),
                matchQuality: analysis.matchQuality,
                disclaimer:
                  analysis.matchQuality === "faithful"
                    ? ANNOTATE_DRY_RUN_FAITHFUL_DISCLAIMER
                    : MATCH_PREVIEW_DISCLAIMER,
                reportSource,
                ruleCount: packageRules.length,
                updateCount: entries.length,
                annotations,
                rulesNeverMatched,
                fieldGaps,
                warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
      });
    },
  );
}
