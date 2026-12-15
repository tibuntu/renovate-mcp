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
  CommandTimeoutError,
  validatorTimeoutMs,
  trackTemp,
  untrackTemp,
} from "../lib/renovateCli.js";
import type { RuntimeWarning } from "../lib/runtimeWarnings.js";
import { configRecord, filenameString, pathString } from "../lib/inputLimits.js";
import { serializeConfig, isPackageJsonTarget } from "../lib/configWriter.js";
import { assertRepoDir } from "../lib/toolInputs.js";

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

export function registerWriteConfig(server: McpServer, mode: ServerMode = STDIO_MODE): void {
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
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  wrote: false,
                  reason: "force-confirmation-missing",
                  hint: `force=true requires confirmForce='${FORCE_CONFIRMATION_TOKEN}'. This guard exists to make accidental overrides harder under prompt-injected tool calls.`,
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      const repoError = await assertRepoDir(repoPath);
      if (repoError) return { isError: true, content: [{ type: "text", text: repoError }] };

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
        return {
          isError: true,
          content: [{ type: "text", text: "filename escapes repoPath" }],
        };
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
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  wrote: false,
                  reason: writeResult.reason,
                  hint: writeResult.hint,
                },
                null,
                2,
              ),
            },
          ],
        };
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
            const failPayload: Record<string, unknown> = { wrote: false, reason, validationOutput, hint };
            if (runtimeWarnings.length > 0) failPayload.warnings = runtimeWarnings;
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(failPayload, null, 2),
                },
              ],
            };
          }

          await fs.rename(tmp, target);
          renamed = true;
          const okPayload: Record<string, unknown> = {
            wrote: true,
            path: rel,
            mode: writeResult.mode,
            bytes: Buffer.byteLength(payload),
            valid,
            validationOutput: valid ? undefined : validationOutput,
          };
          if (runtimeWarnings.length > 0) okPayload.warnings = runtimeWarnings;
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(okPayload, null, 2),
              },
            ],
          };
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
    },
  );
}
