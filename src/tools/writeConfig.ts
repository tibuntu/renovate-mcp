import { z } from "zod";
import path from "node:path";
import { promises as fs } from "node:fs";
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import {
  run,
  resolveRenovateTool,
  formatMissingBinaryError,
  formatTimeoutError,
  CommandAbortedError,
  CommandTimeoutError,
  validatorTimeoutMs,
  trackTemp,
  untrackTemp,
} from "../lib/renovateCli.js";
import type { RuntimeWarning } from "../lib/runtimeWarnings.js";
import { configRecord, filenameString, pathString, refString, repoString } from "../lib/inputLimits.js";
import { serializeConfig, isPackageJsonTarget } from "../lib/configWriter.js";
import { CONFIG_FILE_NAMES } from "../lib/configLocations.js";
import { checkedOutBranch, isSymlinkEntry, publishChange } from "../lib/repoPublish.js";
import type { ServiceRuntime } from "../lib/serverMode.js";
import { assertRepoDir, boundaryRelabeler, pathRelabeler, serverPathMap, toolInput, withRepo } from "../lib/toolInputs.js";
import { SERVER_VERSION } from "../lib/version.js";

// Resolve symlinks in `p`, walking up to the nearest existing ancestor when
// tail components don't exist yet (e.g. a new subdir we're about to mkdir).
// This matters for the escape check: `fs.rename` follows symlinks along the
// parent path, so the check must compare the same canonical tree.
async function resolveWithExistingAncestor(p: string): Promise<string> {
  const suffixes: string[] = [];
  let current = p;
  while (true) {
    try {
      const resolved = await fs.realpath(current);
      return suffixes.length ? path.join(resolved, ...suffixes) : resolved;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const parent = path.dirname(current);
      if (parent === current) throw err;
      suffixes.unshift(path.basename(current));
      current = parent;
    }
  }
}

const FORCE_CONFIRMATION_TOKEN = "YES_OVERRIDE_VALIDATION";

type Mode = "fresh-write" | "round-trip";
// Key order is the order of the JSON the tool returns.
type Written = { wrote: true; path: string; mode: Mode; bytes: number; valid: boolean; validationOutput?: string; warnings?: RuntimeWarning[] };
type Refusal = { wrote: false; reason: string; validationOutput?: string; hint: string; warnings?: RuntimeWarning[] };
type Attempt = Written | Refusal | { error: string };

const jsonResult = (payload: Record<string, unknown>, isError: boolean) => ({
  ...(isError ? { isError: true as const } : {}),
  content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
});

// Service mode has no `force`: a refusal there names what to change, not how to override.
const SERVICE_HINTS: Record<string, string> = {
  "json5-not-jsonc-compatible":
    "This .json5 file uses JSON5-only syntax (unquoted keys, single-quoted strings, hex literals, etc.) that cannot be edited safely. Rewrite it as JSONC in the repository first (comments and trailing commas are kept), or pick another config filename.",
  "existing-file-unparseable": "The existing file could not be parsed as JSON or JSONC. Fix it in the repository and retry.",
  "validation-failed": "Fix the config and retry. This service only opens a pull request for a config that validates.",
  "validator-unavailable": "renovate-config-validator could not be run on this service; nothing was pushed. Call check_setup and tell the operator.",
  "validator-timeout": "The validator timed out; the config was NOT validated and nothing was pushed. Retry shortly.",
};

/**
 * Temp file, validate, atomic rename, under `repoPath` (the user's repository
 * in stdio, the fetched clone in service mode). `service` only changes the
 * wording: hints never offer `force`, and validator output names `filename`
 * in place of the temp file.
 */
async function writeValidated(
  repoPath: string,
  config: Record<string, unknown>,
  filename: string,
  force: boolean,
  service: boolean,
): Promise<Attempt> {
  const hintFor = (reason: string, hint: string) => (service ? (SERVICE_HINTS[reason] ?? hint) : hint);
  const repoAbs = path.resolve(repoPath);
  const requested = path.resolve(repoAbs, filename);
  const rel = path.relative(repoAbs, requested);

  // A symlinked target is written through: the rename below replaces the
  // file the link points at, so the link survives and the shared file
  // changes. The escape check therefore runs against that real path.
  // Format decisions (package.json nesting, .json5 refusal) still follow
  // `requested` — the name the caller asked for, not the link's target.
  const repoReal = await fs.realpath(repoAbs);
  const target = await resolveWithExistingAncestor(requested);
  const checkRel = path.relative(repoReal, path.dirname(target));
  // Not a bare `startsWith("..")`: a directory may be named `..cfg`.
  if (checkRel === ".." || checkRel.startsWith(`..${path.sep}`) || path.isAbsolute(checkRel)) {
    return { error: "filename escapes repoPath" };
  }

  // Read the existing file (if present) so the writer can produce a
  // round-trip-preserving edit. On `force: true` we deliberately SKIP
  // this read — per ADR-0002 the force path is a clean rewrite via
  // JSON.stringify, and the user has accepted that comments/key-order
  // will be lost. Exception: package.json. A whole-file rewrite there IS
  // the clobber, so the nested round-trip at ["renovate"] always runs.
  const packageJson = isPackageJsonTarget(requested);
  let existing: string | undefined = undefined;
  if (!force || packageJson) {
    try {
      existing = await fs.readFile(target, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  const writeResult = serializeConfig({
    targetPath: requested,
    nextConfig: config,
    existing,
  });

  if ("refuse" in writeResult) {
    // Refusal short-circuits BEFORE any temp file is written (ADR-0002).
    return { wrote: false, reason: writeResult.reason, hint: hintFor(writeResult.reason, writeResult.hint) };
  }

  const payload = writeResult.bytes;
  // Randomize the suffix so two concurrent writes don't collide, and use
  // `flag: "wx"` (O_CREAT|O_EXCL) so a pre-existing symlink at the temp
  // path is refused with EEXIST instead of silently followed (issue #129).
  // Both temp names end in `.json`: renovate-config-validator dispatches
  // on the file extension and rejects anything else as "Unsupported file
  // type", which would fail every non-force write.
  const tmp = `${target}.renovate-mcp-tmp-${randomUUID()}.json`;
  // package.json: the validator must see ONLY the Renovate slice — handed
  // the full file it would reject name/version/dependencies as unknown
  // options. The slice gets its own temp file, never named package.json.
  const sliceTmp = packageJson
    ? `${target}.renovate-mcp-slice-${randomUUID()}.json`
    : undefined;
  // First directory mkdir created (undefined when all existed): a write
  // that ends without renaming removes these again, deepest first.
  const createdRoot = await fs.mkdir(path.dirname(target), { recursive: true });
  let renamed = false;
  try {
    // rename() keeps tmp's inode, so tmp's mode becomes the target's. Capture
    // an existing regular file's permission bits so an overwrite does not
    // silently tighten e.g. 0644 to 0600. `stat` (not `lstat`): `target` is
    // already a realpath, and a dangling link must read as ENOENT (new file).
    // A concurrent chmod between this stat and the rename is lost; benign.
    let targetMode: number | undefined = undefined;
    try {
      const st = await fs.stat(target);
      if (st.isFile()) targetMode = st.mode & 0o777;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    // Create tmp 0o600 when copying a mode over it (owner-only until the
    // fchmod below); for a new file ask for 0o666 so the kernel applies the
    // process umask, avoiding the deprecated no-arg process.umask(). While the
    // validator runs, tmp is as readable as the written file would be (also
    // when validation then refuses the write); it never exceeds that. The
    // mode is set through the open handle (fchmod), never `fs.chmod(tmp)`,
    // which would re-resolve the path and follow a symlink swapped in at
    // that name. The open stays outside the
    // try: on EEXIST the entry at tmp is not ours, so `finally` must not
    // unlink it.
    const fh = await fs.open(tmp, "wx", targetMode === undefined ? 0o666 : 0o600);
    trackTemp(tmp); // only now: we created it

    try {
      try {
        await fh.writeFile(payload);
        if (targetMode !== undefined) await fh.chmod(targetMode);
      } finally {
        await fh.close();
      }
      if (sliceTmp) {
        await fs.writeFile(sliceTmp, JSON.stringify(config, null, 2) + "\n", {
          flag: "wx",
          mode: 0o600,
        });
        trackTemp(sliceTmp);
      }
      let valid = false;
      let validationOutput = "";
      let validatorMissing = false;
      let validatorTimedOut = false;
      let runtimeWarnings: RuntimeWarning[] = [];
      try {
        const tool = resolveRenovateTool("renovate-config-validator");
        // --no-global (after the file): validate as a repo config, not as
        // global self-hosted config — see validateConfig.ts.
        const v = await run(tool.cmd, [...tool.prefixArgs, sliceTmp ?? tmp, "--no-global"], {
          timeoutMs: validatorTimeoutMs(),
        });
        validationOutput = (v.stdout + v.stderr).trim();
        valid = v.exitCode === 0;
        runtimeWarnings = v.runtimeWarnings;
      } catch (err) {
        if (err instanceof CommandTimeoutError) {
          // The validator ran but overran its budget — its own refusal
          // reason below, never "validator-unavailable".
          validatorTimedOut = true;
          validationOutput = formatTimeoutError("renovate-config-validator", err);
        } else {
          validatorMissing = true;
          validationOutput = formatMissingBinaryError("renovate-config-validator", err as Error);
        }
      }
      // The temp file's path is server-internal there: the validator's messages name the file asked for.
      if (service) validationOutput = pathRelabeler(sliceTmp ? [sliceTmp, tmp] : [tmp], rel)(validationOutput);

      if (!valid && !force) {
        const [reason, hint] = validatorMissing
          ? [
              "validator-unavailable",
              "The bundled renovate-config-validator failed to spawn. Set RENOVATE_CONFIG_VALIDATOR_BIN to a working binary or reinstall renovate-mcp, then retry. Pass force=true to skip validation entirely.",
            ]
          : validatorTimedOut
            ? [
                "validator-timeout",
                "The validator timed out; the config was NOT validated. Retry, or check machine load. Do not use force=true to bypass a timeout.",
              ]
            : ["validation-failed", "Pass force=true to write anyway."];
        const refusal: Refusal = { wrote: false, reason, validationOutput, hint: hintFor(reason, hint) };
        if (runtimeWarnings.length > 0) refusal.warnings = runtimeWarnings;
        return refusal;
      }

      await fs.rename(tmp, target);
      renamed = true;
      const written: Written = {
        wrote: true,
        path: rel,
        mode: writeResult.mode,
        bytes: Buffer.byteLength(payload),
        valid,
        validationOutput: valid ? undefined : validationOutput,
      };
      if (runtimeWarnings.length > 0) written.warnings = runtimeWarnings;
      return written;
    } finally {
      // No-op when rename already moved tmp (ENOENT); otherwise cleans up on
      // validation failure or a mid-flight rename error (see #57).
      await fs.unlink(tmp).catch(() => undefined);
      untrackTemp(tmp);
      if (sliceTmp) {
        await fs.unlink(sliceTmp).catch(() => undefined);
        untrackTemp(sliceTmp);
      }
    }
  } finally {
    if (!renamed && createdRoot !== undefined) {
      // Non-recursive rmdir never deletes content; stop at the first failure.
      for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
        if (await fs.rmdir(dir).then(() => false, () => true)) break;
        if (dir === createdRoot) break;
      }
    }
  }
}

const PR_BODY_MAX_CHARS = 20_000;
const PR_TITLE_MAX_CHARS = 200;

/** True when `filename`, or a directory on the way to it, exists in the clone as something a config cannot be written to. */
async function blockedInClone(dir: string, filename: string): Promise<boolean> {
  const parts = filename.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const st = await fs.lstat(path.join(dir, ...parts.slice(0, i))).catch(() => null);
    if (!st) return false;
    if (i < parts.length ? !st.isDirectory() : !st.isFile()) return true;
  }
  return false;
}

/**
 * Service mode (ADR-0012), registered only when the service holds a write
 * token: the same validate-then-rename write, on the fetched clone, then one
 * commit on the service's own branch for the base branch and a pull or merge
 * request from it, opened once and updated by later calls. Nothing is pushed
 * unless the config validated; there is no `force`.
 */
function registerServiceWriteConfig(server: McpServer, mode: ServerMode, service: ServiceRuntime): void {
  const request = service.config.platform === "gitlab" ? "merge request" : "pull request";
  server.registerTool(
    "write_config",
    {
      title: "Open a pull request with a Renovate config",
      // A second call replaces the service's own earlier proposal (its branch, and the request's title and
      // description), so it overwrites; the same call twice ends in the same branch and the same request.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      description: `Propose a Renovate config for a repository as a ${request}. Fetches \`repo\`, edits the config file (comments and key order of an existing file are kept), runs renovate-config-validator, and only when the config validates pushes one commit to this service's own branch for the base branch and opens the ${request} against it. An open ${request} from an earlier call is updated instead of a second one being opened. No other branch is written. Returns the branch, the ${request} URL and whether it was opened or updated.`,
      inputSchema: toolInput(mode, {
        repo: repoString("Repository as `owner/repo` on the service's platform."),
        ref: refString(`Base branch of the ${request} (a branch, not a tag). Default: the repository's default branch.`).optional(),
        config: configRecord("The Renovate config object"),
        filename: z
          .enum(CONFIG_FILE_NAMES as [string, ...string[]])
          .default("renovate.json")
          .describe("Config file to write, one of the locations Renovate reads (default renovate.json)."),
        title: z
          .string()
          .min(1)
          .max(PR_TITLE_MAX_CHARS)
          // One visible line: it is also the commit subject. A refine, so the JSON schema carries no \p{…} pattern.
          .refine((t) => /\S/u.test(t) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(t), "title must be a single line of visible text")
          .optional()
          .describe(`Title of the ${request} and subject of the commit. Default: "Configure Renovate", or "Update Renovate config" when the file exists.`),
        body: z
          .string()
          .max(PR_BODY_MAX_CHARS)
          .optional()
          .describe(`Description of the ${request} (Markdown): what the config does and why.`),
      }),
    },
    async ({ repo, ref, config, filename, title, body }, ctx) => {
      const signal = ctx?.mcpReq.signal;
      const refuse = (reason: string, hint: string, extra: Record<string, unknown> = {}) =>
        jsonResult({ wrote: false, reason, ...extra, hint }, true);
      const result = await withRepo(mode, { repo, ref }, signal, async (dir) => {
        let base: string | null;
        let blocked: boolean;
        try {
          base = await checkedOutBranch(service, dir, signal);
          blocked = base !== null && ((await isSymlinkEntry(service, dir, filename, signal)) || (await blockedInClone(dir, filename)));
        } catch (err) {
          // git timed out, was cancelled with the call, or could not be run: nothing was written yet.
          const why = err instanceof CommandTimeoutError ? "timed out" : err instanceof CommandAbortedError ? "was cancelled" : "could not be run";
          return refuse("commit-failed", `git ${why} in the fetched copy of \`${repo}\`; nothing was pushed.`);
        }
        if (!base) {
          return refuse(
            "ref-not-a-branch",
            ref === undefined
              ? `The fetched copy of \`${repo}\` has no branch checked out; pass the base branch as \`ref\`.`
              : `\`ref\` must name a branch to open the ${request} against; \`${ref}\` is not one.`,
          );
        }
        if (blocked) {
          return refuse(
            "target-not-a-regular-file",
            `\`${filename}\` (or a directory on the way to it) is a symlink or not a regular file in \`${repo}\`. Pick another config filename.`,
          );
        }
        const existed = await fs.stat(path.join(dir, filename)).then(() => true, () => false);
        const attempt = await writeValidated(dir, config, filename, false, true);
        if ("error" in attempt) return { isError: true, content: [{ type: "text", text: attempt.error }] };
        if (!attempt.wrote) return jsonResult(attempt, true);

        const published = await publishChange(
          service,
          {
            repo,
            dir,
            file: filename,
            base,
            title: title?.trim() ?? (existed ? "Update Renovate config" : "Configure Renovate"),
            body: `${body?.trim() || `Proposed Renovate config in \`${filename}\`.`}\n\n---\nOpened through renovate-mcp ${SERVER_VERSION} at a user's request. The config passed \`renovate-config-validator\`.`,
          },
          { signal },
        );
        if (!published.ok) {
          const { reason, error, branch, branchRemoved } = published;
          const left = branch === undefined ? {} : { branch, branchRemoved };
          const hint =
            branch !== undefined && !branchRemoved
              ? `${error} The branch \`${branch}\` may exist in \`${repo}\` without a ${request}; call again to open one, or delete it.`
              : error;
          return refuse(reason, hint, left);
        }
        if (!published.changed) {
          // Not an error: the base branch already holds exactly this config.
          return jsonResult(
            { wrote: false, reason: "no-changes", baseBranch: base, hint: `\`${filename}\` on \`${base}\` already has this content; no ${request} was opened.` },
            false,
          );
        }
        return jsonResult(
          {
            ...attempt,
            baseBranch: base,
            branch: published.branch,
            commit: published.commit,
            pullRequest: published.pullRequest,
            ...(published.warnings ? { warnings: published.warnings } : {}),
          },
          false,
        );
      });
      // Validator and error text can still name a server directory; the clone itself was relabelled by withRepo.
      const relabel = boundaryRelabeler(serverPathMap());
      return { ...result, content: result.content.map((c) => (c.type === "text" ? { ...c, text: relabel(c.text) } : c)) };
    },
  );
}

export function registerWriteConfig(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  if (mode.kind === "service") {
    // No write token, no tool: a read-only deployment holds nothing that can push.
    if (mode.service.config.write) registerServiceWriteConfig(server, mode, mode.service);
    return;
  }
  server.registerTool(
    "write_config",
    {
      title: "Write Renovate config",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      description:
        "Write a Renovate config to disk. Runs renovate-config-validator first — refuses to write if validation fails unless force=true (which additionally requires confirmForce).",
      inputSchema: z.object({
        repoPath: pathString("Absolute path to the repository root"),
        config: configRecord("The Renovate config object"),
        filename: filenameString(
          "Target filename relative to repoPath (default renovate.json)",
        ).default("renovate.json"),
        force: z
          .boolean()
          .default(false)
          .describe("Write even if validation fails. Requires confirmForce."),
        confirmForce: z
          .literal(FORCE_CONFIRMATION_TOKEN)
          .optional()
          .describe(
            `Must be set to the literal '${FORCE_CONFIRMATION_TOKEN}' when force is true. The unusual literal exists to make accidental overrides harder under prompt-injected tool calls.`,
          ),
      }),
    },
    async ({ repoPath, config, filename, force, confirmForce }) => {
      if (force && confirmForce !== FORCE_CONFIRMATION_TOKEN) {
        return jsonResult(
          {
            wrote: false,
            reason: "force-confirmation-missing",
            hint: `force=true requires confirmForce='${FORCE_CONFIRMATION_TOKEN}'. This guard exists to make accidental overrides harder under prompt-injected tool calls.`,
          },
          true,
        );
      }

      const repoError = await assertRepoDir(repoPath);
      if (repoError) return { isError: true, content: [{ type: "text", text: repoError }] };

      const attempt = await writeValidated(repoPath, config, filename, force, false);
      if ("error" in attempt) return { isError: true, content: [{ type: "text", text: attempt.error }] };
      return jsonResult(attempt, !attempt.wrote);
    },
  );
}
