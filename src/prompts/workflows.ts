import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { NO_CONFIG_FOUND } from "../lib/toolInputs.js";

// ponytail: prompts return exactly one user-role text message each — the
// documented GetPromptResult shape, nothing fancier (no multi-turn scripting).
function userMessage(text: string) {
  return {
    messages: [
      {
        role: "user" as const,
        content: { type: "text" as const, text },
      },
    ],
  };
}

// Version args are interpolated into prompt text; a single token keeps a
// newline from smuggling extra instruction lines in.
const VERSION_PATTERN = /^[\w.+-]+$/;

// The `repoPath` argument in stdio, `repo` in service mode. Typed as the stdio
// shape; the handlers read `repo` through `repoOf`.
function repoArg(mode: ServerMode): { repoPath: z.ZodString } {
  const shape =
    mode.kind === "service"
      ? { repo: z.string().max(256).describe("Repository as `owner/repo` on the service's platform.") }
      : { repoPath: z.string().max(4096).describe("Absolute path to the repository root.") };
  return shape as unknown as { repoPath: z.ZodString };
}
const repoOf = (rest: object): string => (rest as { repo: string }).repo;

const SERVICE_HANDOFF =
  "Give the user the final config to commit as `renovate.json` (or their existing config file); this service cannot write files.";
// A service with a write token (ADR-0012): the last step opens a pull request instead.
const serviceWriteHandoff = (repo: string) =>
  `Only after the user explicitly confirms, call write_config with repo "${repo}", the config, and the existing config file's name as filename when there is one (see read_config), to open a pull request (an open one from an earlier call is updated instead). Never call write_config before that confirmation. Give the user the pull request URL it returns.`;

function serviceDesign(handoff: string, repo: string, intent?: string) {
  return userMessage(
    [
      `Design a Renovate config for the repository ${repo}.`,
      "",
      `1. Call check_setup with repo "${repo}" first to surface any setup problems.`,
      `2. Call read_config with repo "${repo}" to see the current config, if any.`,
      intent
        ? `3. Call suggest_presets with query "${intent}" to get ranked presets and, if coverage is weak, an unvalidated draft config skeleton.`
        : "3. Ask the user what they want Renovate to do, then call suggest_presets with that intent as the query.",
      "4. Call resolve_config and explain_config on the resulting draft/config so you can show what it actually resolves to and which preset set each field.",
      "5. Call validate_config and lint_config against the draft to catch schema errors and Renovate-specific footguns, and explain_paths with repo (plus the draft as configContent) to check which files its includePaths / ignorePaths keep.",
      `6. Call dry_run with repo "${repo}" and the draft as configContent to preview the actual updates Renovate would propose with it. The draft runs in a temporary copy of the repo; read reportErrors for config errors.`,
      "7. Summarize the plan (presets used, resolved effective config, dry-run results) and ask the user to confirm.",
      `8. ${handoff}`,
    ].join("\n"),
  );
}

function serviceDebug(handoff: string, repo: string, depName?: string) {
  const dep = depName ? `"${depName}"` : "the chosen depName";
  return userMessage(
    [
      `Debug packageRules behavior for the repository ${repo}${depName ? ` and dependency "${depName}"` : ""}.`,
      "",
      `1. Call check_setup with repo "${repo}" first to surface any setup problems.`,
      `2. Call read_config with repo "${repo}" to load the current config.`,
      depName
        ? `3. Call test_package_rules with repo and depName "${depName}" (plus any other known fields: datasource, manager, currentValue, newValue, newVersion, updateType, …) to see which packageRules match this hypothetical dependency and what each contributes. Treat its \`rendered\` block as a preview and read its missingTemplateVariables before quoting a name.`
        : "3. Ask the user which dependency to investigate (and any known fields: datasource, manager, currentValue, newValue, newVersion, updateType, …), then call test_package_rules with repo and those fields. Treat its `rendered` block as a preview and read its missingTemplateVariables before quoting a name.",
      `4. Call dry_run with repo "${repo}" to get the real Renovate report. On a large repository the service may narrow it (warnings say so) or leave it out with an index of package files: then call dry_run again with packageFiles set to the file(s) that hold the dependency.`,
      "5. Call annotate_dry_run, passing the `report` from that result (plus repo), to attribute each proposed update to the packageRules that caused it, and flag rules that never matched.",
      `6. Call explain_dependency, passing the \`report\` from that result, ${dep} and repo, to see whether the dependency was found at all, its skipReason, proposed updates, warnings and the rules that matched it.`,
      "7. State the verdict: name the exact packageRules index/indices and matcher(s) that decided the outcome, explain any skipReason, and call out any rulesNeverMatched that look like dead rules.",
      `8. If a config change fixes it, validate it. ${handoff}`,
    ].join("\n"),
  );
}

function serviceAuthor(handoff: string, repo: string, description: string) {
  return userMessage(
    [
      `Author a Renovate customManagers entry for the repository ${repo}: ${description}`,
      "",
      `1. Call check_setup with repo "${repo}" first to surface any setup problems.`,
      '2. Draft a customManagers entry (customType "regex" or "jsonata") matching the description above.',
      "3. Call preview_custom_manager with repo and the draft manager. Iterate on managerFilePatterns/matchStrings until the file/line hits and extracted dep info look right.",
      "4. Call validate_config and lint_config against the full config (existing config plus the new customManagers entry).",
      "5. Call dry_run with repo and the full config from step 4 as configContent to confirm the manager behaves as expected end to end. The draft runs in a temporary copy of the repo; read reportErrors for config errors.",
      "6. Summarize the entry and the dry-run result, and ask the user to confirm.",
      `7. ${handoff}`,
    ].join("\n"),
  );
}

function serviceOnboard(handoff: string, repo: string, intent?: string) {
  return userMessage(
    [
      `Onboard the repository ${repo} to Renovate: it has no Renovate config yet.`,
      "",
      `1. Call check_setup with repo "${repo}" first to surface any setup problems.`,
      `2. Call read_config with repo "${repo}". A "${NO_CONFIG_FOUND}" message is the expected outcome. If a config is found, stop and tell the user to use the design-renovate-config prompt instead.`,
      `3. Call dry_run with repo "${repo}" and dryRunMode "extract" to list the managers and package files Renovate detects (no version lookups, so it is fast). Summarize the detected ecosystems for the user.`,
      intent
        ? `4. Call suggest_presets with a query combining the detected ecosystems and the user's intent "${intent}", and use the returned draft.config as the starting point.`
        : "4. Ask the user what they want Renovate to do, then call suggest_presets with a query combining the detected ecosystems and that intent, and use the returned draft.config as the starting point.",
      "5. Call lint_config and validate_config against the draft and fix any findings. Then call explain_paths with repo and the draft as configContent to confirm its ignorePaths do not drop package files detected in step 3.",
      `6. Call dry_run with repo "${repo}" (default full mode) and the draft as configContent to preview the actual updates Renovate would propose with it; read reportErrors and fix the draft if needed.`,
      "7. Summarize the draft config, the detected ecosystems and the dry-run results, and ask the user to confirm.",
      `8. ${handoff}`,
    ].join("\n"),
  );
}

function serviceUpgrade(handoff: string, repo: string, fromVersion?: string, toVersion?: string) {
  return userMessage(
    [
      `The Renovate bot for the repository ${repo} was upgraded${fromVersion ? ` from ${fromVersion}` : ""}${toVersion ? ` to ${toVersion}` : ""}. Check whether the config needs changes and which new features are worth adopting.`,
      "",
      `1. Call check_setup with repo "${repo}". Note the Renovate version it reports: every check below runs against that version, not necessarily the user's bot.${toVersion ? ` Compare it with ${toVersion}.` : " Ask the user which Renovate version their bot runs now."} If they differ, say so up front.`,
      `2. Call read_config with repo "${repo}" to load the current config.`,
      "3. Required changes: call migrate_config, lint_config and validate_config on that config. Report the migration diff, the deprecated-key and other lint findings, and any validation errors.",
      `4. Call dry_run with repo "${repo}" and dryRunMode "extract" to list the managers and package files the repo uses.`,
      "5. Feature discovery: if you can read Renovate's release notes for the version range (https://github.com/renovatebot/renovate/releases), pick out new options, managers, presets and behaviour changes that affect this repo. Otherwise read renovate://options and renovate://managers and look for options relevant to the detected managers that the config does not use yet. State which source you used.",
      "6. Summarize in two parts: required changes (from step 3) and optional features (from step 5, each tied to something in this repo). Propose a concrete updated config and ask the user to confirm.",
      `7. ${handoff}`,
    ].join("\n"),
  );
}

export function registerWorkflowPrompts(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  const svc = mode.kind === "service";
  const canWrite = mode.kind === "service" && mode.service.config.write !== undefined;
  const handoff = (repo: string) => (canWrite ? serviceWriteHandoff(repo) : SERVICE_HANDOFF);
  // Service descriptions drop the report file, and write_config unless the service can open pull requests; stdio text is untouched.
  const svcDesc = (s: string) => {
    if (!svc) return s;
    const inline = s.replace("dry_run with a report file", "dry_run");
    return canWrite
      ? inline.replace("saved Renovate config", "validated Renovate config in a pull request")
      : inline
          .replace(", then write_config on confirmation.", ", then hand the config to the user.")
          .replace(", and write_config on confirmation.", ", and hand the config to the user.")
          .replace(" write_config only on confirmation.", " The config goes to the user to commit.")
          .replace("saved Renovate config", "validated Renovate config");
  };
  server.registerPrompt(
    "design-renovate-config",
    {
      title: "Design a Renovate config",
      description:
        svcDesc("Go from intent to a validated, saved Renovate config: check_setup, read_config, suggest_presets, resolve/explain the draft, validate + lint, dry_run the draft, then write_config on confirmation."),
      argsSchema: z.object({
        ...repoArg(mode),
        intent: z
          .string()
          .max(2048)
          .optional()
          .describe('Free-text intent, e.g. "automerge patches, group dev deps".'),
      }),
    },
    ({ repoPath, intent, ...rest }) =>
      svc ? serviceDesign(handoff(repoOf(rest)), repoOf(rest), intent) : userMessage(
        [
          `Design a Renovate config for the repo at ${repoPath}.`,
          "",
          `1. Call check_setup with repoPath "${repoPath}" first to surface any token/CLI setup problems.`,
          `2. Call read_config with repoPath "${repoPath}" to see the current config, if any.`,
          intent
            ? `3. Call suggest_presets with query "${intent}" to get ranked presets and, if coverage is weak, an unvalidated draft config skeleton.`
            : '3. Ask the user what they want Renovate to do, then call suggest_presets with that intent as the query.',
          "4. Call resolve_config and explain_config on the resulting draft/config so you can show what it actually resolves to and which preset set each field.",
          "5. Call validate_config and lint_config against the draft to catch schema errors and Renovate-specific footguns, and explain_paths with repoPath (plus the draft as configContent) to check which files its includePaths / ignorePaths keep — presets like config:recommended silently ignore test/ and examples/ directories.",
          "6. Call dry_run with repoPath and the draft as configContent to preview the actual updates Renovate would propose with it. The draft runs in a temporary copy of the repo, so nothing is written yet; check configSource is \"input\" and read reportErrors for config errors.",
          "7. Summarize the plan (presets used, resolved effective config, dry-run results) and ask the user to confirm.",
          "8. Only after the user explicitly confirms, call write_config with repoPath to save. Never call write_config before that confirmation.",
        ].join("\n"),
      ),
  );

  server.registerPrompt(
    "debug-package-rule",
    {
      title: "Debug why a packageRule did or didn't match",
      description:
        svcDesc("Trace a packageRules decision for a dependency: read_config, test_package_rules, dry_run with a report file, annotate_dry_run, explain_dependency, then a verdict naming rule indices and matchers."),
      argsSchema: z.object({
        ...repoArg(mode),
        depName: z
          .string()
          .max(2048)
          .optional()
          .describe("The dependency name to investigate, if known."),
      }),
    },
    ({ repoPath, depName, ...rest }) =>
      svc ? serviceDebug(handoff(repoOf(rest)), repoOf(rest), depName) : userMessage(
        [
          `Debug packageRules behavior for the repo at ${repoPath}${depName ? ` and dependency "${depName}"` : ""}.`,
          "",
          `1. Call check_setup with repoPath "${repoPath}" first to surface any token/CLI setup problems.`,
          `2. Call read_config with repoPath "${repoPath}" to load the current config.`,
          depName
            ? `3. Call test_package_rules with repoPath and depName "${depName}" (plus any other known fields — datasource, manager, currentValue, newValue, newVersion, updateType, …) to see which packageRules match this hypothetical dependency, which matcher decided each, and what each contributes. Its \`rendered\` block shows the branchName, commitMessage and prTitle the matched config produces; treat it as a preview and read its missingTemplateVariables before quoting a name.`
            : "3. Ask the user which dependency to investigate (and any known fields — datasource, manager, currentValue, newValue, newVersion, updateType, …), then call test_package_rules with repoPath and those fields. Its `rendered` block shows the branchName, commitMessage and prTitle the matched config produces; treat it as a preview and read its missingTemplateVariables before quoting a name.",
          "4. Call dry_run against the repo with reportOutputPath set to a temp file path, to get the real Renovate report without a huge inline payload.",
          "5. Call annotate_dry_run with reportPath pointing at that same file (plus repoPath) to attribute each proposed update to the packageRules that caused it, and flag rules that never matched.",
          depName
            ? `6. Call explain_dependency with reportPath pointing at that same file, depName "${depName}" and repoPath, to see whether the dependency was found at all, its skipReason, proposed updates, warnings and the rules that matched it.`
            : "6. Call explain_dependency with reportPath pointing at that same file, the chosen depName and repoPath, to see whether the dependency was found at all, its skipReason, proposed updates, warnings and the rules that matched it.",
          "7. State the verdict: name the exact packageRules index/indices and matcher(s) that decided the outcome for this dependency, explain any skipReason, call out any rulesNeverMatched that look like dead rules, and quote the rendered branch / commit / PR names if the user is tuning templates.",
        ].join("\n"),
      ),
  );

  server.registerPrompt(
    "author-custom-manager",
    {
      title: "Author a custom manager",
      description:
        svcDesc("Draft and iterate on a customManagers entry (regex or jsonata) with preview_custom_manager, then validate + lint + dry_run the draft config, and write_config on confirmation."),
      argsSchema: z.object({
        ...repoArg(mode),
        description: z
          .string()
          .max(2048)
          .describe("What to extract, and from which files, e.g. \"docker image tags from Dockerfiles\"."),
      }),
    },
    ({ repoPath, description, ...rest }) =>
      svc ? serviceAuthor(handoff(repoOf(rest)), repoOf(rest), description) : userMessage(
        [
          `Author a Renovate customManagers entry for the repo at ${repoPath}: ${description}`,
          "",
          `1. Call check_setup with repoPath "${repoPath}" first to surface any token/CLI setup problems.`,
          "2. Draft a customManagers entry (customType \"regex\" or \"jsonata\") matching the description above.",
          "3. Call preview_custom_manager with repoPath and the draft manager. Iterate on managerFilePatterns/matchStrings until the file/line hits and extracted dep info look right.",
          "4. Call validate_config and lint_config against the full config (existing config plus the new customManagers entry).",
          "5. Call dry_run with repoPath and the full config from step 4 (existing config plus the new customManagers entry) as configContent to confirm the manager behaves as expected end to end. The draft runs in a temporary copy of the repo, so nothing is written yet; read reportErrors for config errors.",
          "6. Summarize the entry and the dry-run result, and ask the user to confirm.",
          "7. Only after the user explicitly confirms, call write_config with repoPath to save. Never call write_config before that confirmation.",
        ].join("\n"),
      ),
  );

  server.registerPrompt(
    "onboard-repo",
    {
      title: "Onboard a repo without a Renovate config",
      description:
        svcDesc("Create a first Renovate config for a repo that has none: check_setup, read_config (expect none), dry_run in extract mode to detect ecosystems, suggest_presets, validate + lint, a full dry_run of the draft, then write_config on confirmation."),
      argsSchema: z.object({
        ...repoArg(mode),
        intent: z
          .string()
          .max(2048)
          .optional()
          .describe('Free-text intent, e.g. "automerge patches, pin digests".'),
      }),
    },
    ({ repoPath, intent, ...rest }) =>
      svc ? serviceOnboard(handoff(repoOf(rest)), repoOf(rest), intent) : userMessage(
        [
          `Onboard the repo at ${repoPath} to Renovate: it has no Renovate config yet.`,
          "",
          `1. Call check_setup with repoPath "${repoPath}" first to surface any token/CLI setup problems.`,
          `2. Call read_config with repoPath "${repoPath}". A "${NO_CONFIG_FOUND}" error is the expected outcome. If a config is found, stop and tell the user to use the design-renovate-config prompt instead; this prompt is for repos without one.`,
          `3. Call dry_run with repoPath "${repoPath}" and dryRunMode "extract" to list the managers and package files Renovate detects (no version lookups, so it is fast). Summarize the detected ecosystems for the user.`,
          intent
            ? `4. Call suggest_presets with a query combining the detected ecosystems and the user's intent "${intent}" (e.g. "npm and github-actions monorepo, automerge patch updates, pin digests"), and use the returned draft.config as the starting point.`
            : '4. Ask the user what they want Renovate to do, then call suggest_presets with a query combining the detected ecosystems and that intent (e.g. "npm and github-actions monorepo, automerge patch updates, pin digests"), and use the returned draft.config as the starting point.',
          "5. Call lint_config and validate_config against the draft and fix any findings. Then call explain_paths with repoPath and the draft as configContent to confirm its ignorePaths (including the ones presets add) do not drop package files detected in step 3.",
          `6. Call dry_run with repoPath "${repoPath}" (default full mode) and the draft as configContent to preview the actual updates Renovate would propose with it. The draft runs in a temporary copy of the repo, so nothing is written yet; read reportErrors for config errors and fix the draft if needed.`,
          "7. Summarize the draft config, the detected ecosystems and the dry-run results, and ask the user to confirm.",
          "8. Only after the user explicitly confirms, call write_config with repoPath to save. Never call write_config before that confirmation.",
        ].join("\n"),
      ),
  );

  // ponytail: no version-to-version diff data exists in this server (one
  // snapshot, bundled version only), so feature discovery is LLM judgment over
  // release notes or the current option list. Add a committed per-bump option
  // history + resource if this needs to be deterministic.
  server.registerPrompt(
    "check-config-after-upgrade",
    {
      title: "Check a config after a Renovate upgrade",
      description:
        svcDesc("After upgrading the Renovate bot: compare versions with check_setup, apply migrations and lint/validate the existing config, detect the repo's managers, then surface new options or features relevant to this repo. write_config only on confirmation."),
      argsSchema: z.object({
        ...repoArg(mode),
        fromVersion: z
          .string()
          .max(64)
          .regex(VERSION_PATTERN, "Expected a version like 41.0.0.")
          .optional()
          .describe('Renovate version the bot ran before the upgrade, e.g. "41.0.0".'),
        toVersion: z
          .string()
          .max(64)
          .regex(VERSION_PATTERN, "Expected a version like 44.238.2.")
          .optional()
          .describe('Renovate version the bot runs now, e.g. "44.238.2".'),
      }),
    },
    ({ repoPath, fromVersion, toVersion, ...rest }) =>
      svc ? serviceUpgrade(handoff(repoOf(rest)), repoOf(rest), fromVersion, toVersion) : userMessage(
        [
          `The Renovate bot for the repo at ${repoPath} was upgraded${fromVersion ? ` from ${fromVersion}` : ""}${toVersion ? ` to ${toVersion}` : ""}. Check whether the config needs changes and which new features are worth adopting.`,
          "",
          `1. Call check_setup with repoPath "${repoPath}". Note the Renovate version it reports: every check below runs against that version, not necessarily the user's bot.${toVersion ? ` Compare it with ${toVersion}.` : " Ask the user which Renovate version their bot runs now (a hosted bot is usually the latest release)."} If they differ, say so up front: an older bundled version can miss newer migrations or deprecations, a newer one can flag changes the bot does not need yet.`,
          `2. Call read_config with repoPath "${repoPath}" to load the current config and its path.`,
          "3. Required changes: call migrate_config, lint_config and validate_config on that config. Report the migration diff (deprecated keys, renamed or reshaped options), the deprecated-key and other lint findings, and any validation errors.",
          `4. Call dry_run with repoPath "${repoPath}" and dryRunMode "extract" to list the managers and package files the repo uses.`,
          fromVersion
            ? `5. Feature discovery: if you can read Renovate's release notes between ${fromVersion} and ${toVersion ?? "the current version"} (https://github.com/renovatebot/renovate/releases), pick out new options, managers, presets and behaviour changes that affect this repo's managers and config. Otherwise read renovate://options and renovate://managers and look for options relevant to the detected managers that the config does not use yet.`
            : "5. Feature discovery: ask the user for the previous version if they know it, and if you can read Renovate's release notes for that range (https://github.com/renovatebot/renovate/releases), pick out new options, managers, presets and behaviour changes that affect this repo. Otherwise read renovate://options and renovate://managers and look for options relevant to the detected managers that the config does not use yet.",
          "   State which source you used: release notes give a real version diff, the option list only shows what exists now, not what is new.",
          "6. Summarize in two parts: required changes (from step 3) and optional features (from step 5, each tied to something in this repo). Propose a concrete updated config and ask the user to confirm.",
          "7. Only after the user explicitly confirms, call write_config with repoPath to save. Never call write_config before that confirmation.",
        ].join("\n"),
      ),
  );
}
