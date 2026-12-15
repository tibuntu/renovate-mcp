import { z } from "zod";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import {
  analyzePackageRules,
  resolvePackageRules,
  toMatchedRule,
  type MatcherFinding,
} from "../lib/packageRulesAnalysis.js";
import { explainDependency, type DependencyHit } from "../lib/dependencyExplainer.js";
import { resolveReportInput } from "../lib/reportInput.js";
import { configRecord, pathString, reportRecord } from "../lib/inputLimits.js";
import {
  MATCH_PREVIEW_DISCLAIMER,
  OFFLINE_READ_ONLY_ANNOTATIONS,
  repoFields,
  stdioOnly,
  toolInput,
  withConfigSource,
  type ConfigSource,
} from "../lib/toolInputs.js";

type MatchedRule = ReturnType<typeof toMatchedRule>;
type UnevaluatableEntry = MatcherFinding & { ruleIndex: number };

/** Matcher-relevant facts a hit carries, in the shape the packageRules worker expects. */
function contextOf(hit: DependencyHit): Record<string, unknown> {
  const ctx: Record<string, unknown> = {};
  const fields = ["repository", "manager", "packageFile", "depName", "packageName", "datasource", "depType", "currentVersion"] as const;
  for (const f of fields) if (hit[f] !== undefined) ctx[f] = hit[f];
  if (typeof hit.currentValue === "string") ctx.currentValue = hit.currentValue;
  return ctx;
}

export function registerExplainDependency(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "explain_dependency",
    {
      title: "Explain why a dependency was or wasn't updated",
      annotations: OFFLINE_READ_ONLY_ANNOTATIONS,
      description:
        mode.kind === "service"
          ? "Answer \"why was/wasn't dependency X updated?\" from an existing `dry_run` report — offline, no CLI. Finds every extracted occurrence of the dependency under `packageFiles` (matched case-insensitively against `depName` and `packageName`; exact by default, `partial: true` for substring) and returns per hit its `skipReason` / `skipStage`, proposed `updates`, and `warnings`, plus a one-line `verdict` (`not found in report`, `skipped: <reason>`, `extracted; no lookup ran`, `up to date`, or `N update(s) available`, followed by `held: <result>` when a branch result shows the update was held back), remedy `hints`, and `relatedProblems` (report/repo `problems` entries mentioning the dep). Pass the report inline (`report`, raw or a full `dry_run` summary). Optionally add a config source (`repo` or `configContent`) to attach `matchedRules` — the packageRules that matched each hit, evaluated with Renovate's real matchers in a worker thread, plus per-hit `unevaluatable` for matchers that could not be judged (e.g. a missing input field)."
          : "Answer \"why was/wasn't dependency X updated?\" from an existing `dry_run` report — offline, no CLI. Finds every extracted occurrence of the dependency under `packageFiles` (matched case-insensitively against `depName` and `packageName`; exact by default, `partial: true` for substring) and returns per hit its `skipReason` / `skipStage`, proposed `updates`, and `warnings`, plus a one-line `verdict` (`not found in report`, `skipped: <reason>`, `extracted; no lookup ran`, `up to date`, or `N update(s) available`, followed by `held: <result>` when a branch result shows the update was held back), remedy `hints`, and `relatedProblems` (report/repo `problems` entries mentioning the dep). Pass the report inline (`report`, raw or a full `dry_run` summary) via `reportPath` (pair with `dry_run`'s reportOutputPath) or as `logPath` (a Renovate JSON-lines debug log from a real bot run, `LOG_LEVEL=debug LOG_FORMAT=json`). Optionally add a config source (`repoPath` or `configContent`) to attach `matchedRules` — the packageRules that matched each hit, evaluated with Renovate's real matchers in a worker thread, plus per-hit `unevaluatable` for matchers that could not be judged (e.g. a missing input field).",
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
        depName: z
          .string()
          .min(1)
          .max(2048)
          .describe("Dependency to explain; compared case-insensitively against each dep's `depName` and `packageName`."),
        partial: z.boolean().optional().describe("When true, substring match instead of exact. Default false."),
        manager: z.string().max(256).optional().describe("Only consider deps extracted by this manager (e.g. `npm`, `dockerfile`)."),
        ...repoFields(
          mode,
          mode.kind === "service"
            ? "Repository (`owner/repo`); the tool locates and expands its renovate config to attach matchedRules. Use instead of configContent."
            : "Absolute path to the repository root; the tool locates and expands its renovate config to attach matchedRules. Use instead of configContent.",
          { optional: true },
        ),
        configContent: configRecord(
          mode.kind === "service"
            ? "Inline config object whose packageRules to attribute against. Use instead of repo."
            : "Inline config object whose packageRules to attribute against. Use instead of repoPath.",
        ).optional(),
      }),
    },
    async (args, ctx) => {
      const { report, reportPath, logPath, depName, partial, manager } = args;
      const input = await resolveReportInput({ report, reportPath, logPath }, { followPointers: mode.kind === "stdio" });
      if (!input.ok) return { isError: true, content: [{ type: "text", text: input.error }] };
      const reportValue = input.value;
      const reportSource = input.source;

      const explanation = explainDependency(reportValue, { depName, partial, manager });

      const finish = async (src?: ConfigSource): Promise<CallToolResult> => {
      const warnings: string[] = [];
      let hits: Array<DependencyHit & { matchedRules?: MatchedRule[]; unevaluatable?: UnevaluatableEntry[] }> = explanation.hits;
      let matchQuality: string | undefined;
      const configPath = src?.path;
      const source = src?.config;

      if (source && hits.length > 0) {
        const { packageRules, warnings: presetWarnings } = await resolvePackageRules(source, {
          fetchExternal: false,
        });
        const analysis = await analyzePackageRules(packageRules, hits.map(contextOf));
        matchQuality = analysis.matchQuality;
        hits = hits.map((hit, i) => {
          const rules = analysis.contexts[i]?.rules ?? [];
          return {
            ...hit,
            matchedRules: rules.filter((r) => r.matched).map(toMatchedRule),
            unevaluatable: rules.flatMap((r) => r.unevaluatable.map((u) => ({ ruleIndex: r.index, ...u }))),
          };
        });
        warnings.push(...analysis.warnings, ...presetWarnings);
        if (packageRules.length === 0) warnings.push("The resolved config has no packageRules.");
        if (analysis.matchQuality === "preview") warnings.push(MATCH_PREVIEW_DISCLAIMER);
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                depName: explanation.depName,
                reportSource,
                ...(configPath ? { configPath } : {}),
                ...(matchQuality ? { matchQuality } : {}),
                verdict: explanation.verdict,
                hits,
                hints: explanation.hints,
                relatedProblems: explanation.relatedProblems,
                warnings,
              },
              null,
              2,
            ),
          },
        ],
      };
      };

      const wantsConfig = args.configContent || (mode.kind === "service" ? args.repo : args.repoPath);
      return wantsConfig ? withConfigSource(mode, args, ctx?.mcpReq.signal, finish) : finish();
    },
  );
}
