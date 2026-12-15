import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import {
  previewCustomManager,
  type CustomManager,
} from "../lib/customManagerPreview.js";
import { OFFLINE_READ_ONLY_ANNOTATIONS, repoFields, toolInput, withRepo } from "../lib/toolInputs.js";

const managerSchema = z
  .object({
    customType: z.string(),
    managerFilePatterns: z.array(z.string()).min(1).optional(),
    fileMatch: z.array(z.string()).min(1).optional(),
    matchStrings: z.array(z.string()).min(1),
    matchStringsStrategy: z.string().optional(),
    fileFormat: z.enum(["json", "yaml", "toml"]).optional(),
    depNameTemplate: z.string().optional(),
    packageNameTemplate: z.string().optional(),
    currentValueTemplate: z.string().optional(),
    currentDigestTemplate: z.string().optional(),
    datasourceTemplate: z.string().optional(),
    versioningTemplate: z.string().optional(),
    registryUrlTemplate: z.string().optional(),
    depTypeTemplate: z.string().optional(),
    extractVersionTemplate: z.string().optional(),
    autoReplaceStringTemplate: z.string().optional(),
  })
  .passthrough()
  .refine((m) => m.managerFilePatterns !== undefined || m.fileMatch !== undefined, {
    message: "manager requires managerFilePatterns (or the deprecated fileMatch)",
  });

export function registerPreviewCustomManager(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "preview_custom_manager",
    {
      title: "Preview a Renovate custom manager (regex or jsonata)",
      annotations: OFFLINE_READ_ONLY_ANNOTATIONS,
      description: [
        "Preview a Renovate `customManagers` entry against a local repo — fast, offline, no `renovate` invocation. Designed for iterating on a regex or JSONata customManager: shows which files match `managerFilePatterns`, what each `matchStrings` entry extracts, and what dep info the template fields produce.",
        "",
        "Limitations vs. a real Renovate run:",
        "  - Supports `customType: \"regex\"` and `customType: \"jsonata\"` (the latter requires `fileFormat` to be \"json\", \"yaml\", or \"toml\").",
        "  - For `customType: \"jsonata\"`: each `matchStrings` entry is a JSONata expression that may return EITHER an array of objects OR a single object (the single object is auto-wrapped to a one-element array, mirroring Renovate's own schema). Object keys map to dep fields (`depName`, `currentValue`, `datasource`, etc.).",
        "  - As in Renovate's schema, dep fields must be strings when present: a number, boolean, null, object or array fails the whole expression (warned; project with `$string(…)`). Non-dep keys are stripped before templating, so templates only see dep fields. Same `{{groupName}}` template gap as regex — full Handlebars helpers are not implemented.",
        "  - `matchStringsStrategy` supports `any` (the default), `combination` and `recursive` for regex managers; any other value warns and falls back to `any`.",
        "  - `.gitignore` (and `.git/info/exclude`, plus nested `.gitignore`s) is honored like `git` does. `node_modules/` and `.git/` are always skipped as a safety net, even without a `.gitignore`.",
        "",
        "Run the `dry_run` tool afterwards for full-fidelity confirmation.",
      ]
        .join("\n")
        .replace("against a local repo", mode.kind === "service" ? "against a repository" : "against a local repo"),
      inputSchema: toolInput(mode, {
        ...repoFields(mode, mode.kind === "service" ? "Repository (`owner/repo`) to scan" : "Absolute path to the repository root"),
        manager: managerSchema.describe(
          "A single Renovate customManagers entry. `managerFilePatterns` entries are matched against POSIX-style relative paths with Renovate's semantics: a glob (minimatch, dot + case-insensitive) or a `/regex/` (optionally `/regex/i`); `*` matches everything; entries are unioned like Renovate's extract phase, so a leading `!` adds the files the entry does NOT match rather than excluding them. The deprecated `fileMatch` (bare regex strings) is still accepted — each entry is converted to `/…/` and a warning is emitted.",
        ),
        maxFilesWalked: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe(
            "Safety cap on files visited during the directory walk before any managerFilePatterns testing (default 2000). Raise this when the repo is large; prefer narrowing via `.gitignore` first.",
          ),
        maxFilesMatched: z
          .number()
          .int()
          .positive()
          .max(100_000)
          .optional()
          .describe(
            "Safety cap on the number of files included in the result after managerFilePatterns is applied (default 500). Raise this only if the patterns are intentionally broad.",
          ),
        maxHitsPerFile: z
          .number()
          .int()
          .positive()
          .max(10_000)
          .optional()
          .describe("Safety cap on matches per file (default 100)"),
        matchTimeoutMs: z
          .number()
          .int()
          .positive()
          .max(60_000)
          .optional()
          .describe(
            "Wall-clock budget per regex operation, in milliseconds (default 2000). User-supplied patterns run in a worker thread so catastrophic backtracking can't pin the server; this cap decides how long we wait before aborting a single pattern and emitting a warning.",
          ),
        maxFileBytes: z
          .number()
          .int()
          .positive()
          .max(1024 * 1024 * 1024)
          .optional()
          .describe(
            "Per-file size cap in bytes (default 5242880 = 5 MiB). Files whose size exceeds this are skipped with a warning instead of being read into memory — protects against OOM when managerFilePatterns catches a lockfile, generated artifact, or other oversized file.",
          ),
      }),
    },
    async (input, ctx) =>
      withRepo(mode, input, ctx?.mcpReq.signal, async (dir) => {
      const { manager, maxFilesWalked, maxFilesMatched, maxHitsPerFile, matchTimeoutMs, maxFileBytes } = input;
      if (manager.customType !== "regex" && manager.customType !== "jsonata") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `preview_custom_manager only supports customType=\"regex\" or customType=\"jsonata\" (got \"${manager.customType}\"). For other custom manager types, use dry_run.`,
            },
          ],
        };
      }
      if (manager.customType === "jsonata" && !manager.fileFormat) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: 'customType="jsonata" requires "fileFormat" to be one of "json", "yaml", or "toml".',
            },
          ],
        };
      }

      try {
        const result = await previewCustomManager(dir, manager as CustomManager, {
          maxFilesWalked,
          maxFilesMatched,
          maxHitsPerFile,
          matchTimeoutMs,
          maxFileBytes,
        });
        return {
          content: [
            { type: "text", text: JSON.stringify(result, null, 2) },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            { type: "text", text: (err as Error).message },
          ],
        };
      }
      }),
  );
}
