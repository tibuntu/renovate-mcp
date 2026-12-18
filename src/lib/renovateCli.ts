import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { detectRuntimeWarnings, type RuntimeWarning } from "./runtimeWarnings.js";

const requireFromHere = createRequire(import.meta.url);

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  /**
   * Renovate runtime conditions detected from stderr that the caller benefits
   * from knowing about even though the run itself may have succeeded (e.g. RE2
   * native-module dlopen failure causing a silent slow-path fallback). Always
   * present — empty array when nothing was detected.
   */
  runtimeWarnings: RuntimeWarning[];
  /**
   * True when stdout or stderr exceeded MAX_CAPTURE_BYTES and only the tail
   * was kept. Line observers still saw every line.
   */
  truncated: boolean;
}

/** Per-stream cap on captured output; only the tail is kept beyond it. */
export const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
/** Cap on a partial (newline-free) line held for the line observers. */
const MAX_LINE_BYTES = 1024 * 1024;

/**
 * Budget for `renovate-config-validator` runs. `RENOVATE_MCP_VALIDATOR_TIMEOUT_MS`
 * overrides the 30 s default (a test seam, like the `RENOVATE_MCP_*_WORKER_ENTRY`
 * vars); unparseable or non-positive values are ignored.
 */
export function validatorTimeoutMs(): number {
  const raw = Number(process.env.RENOVATE_MCP_VALIDATOR_TIMEOUT_MS);
  return Number.isInteger(raw) && raw > 0 ? raw : 30_000;
}

/**
 * Bounded capture of one stream: chunks are appended as they arrive and whole
 * chunks are dropped from the front once the total passes the cap, so nothing
 * is copied per chunk. Joined once on close.
 */
class TailBuffer {
  private chunks: string[] = [];
  private length = 0;
  truncated = false;

  push(chunk: string): void {
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.length > MAX_CAPTURE_BYTES && this.chunks.length > 1) {
      this.length -= this.chunks.shift()!.length;
      this.truncated = true;
    }
  }

  join(): string {
    const s = this.chunks.join("");
    // A single oversized chunk can still exceed the cap; trim once here.
    if (s.length <= MAX_CAPTURE_BYTES) return s;
    this.truncated = true;
    return s.slice(-MAX_CAPTURE_BYTES);
  }
}

/** Thrown by `run()` when the child exceeded `timeoutMs` and was killed. */
export class CommandTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number, cmd: string, args: string[]) {
    super(`Command timed out after ${timeoutMs}ms: ${cmd} ${args.join(" ")}`);
    this.name = "CommandTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

/** Pids of children still running; each is a process-group leader. */
const liveChildren = new Set<number>();
let exitHooksInstalled = false;

/**
 * SIGKILL every live child's process group. A detached child is no longer in
 * the server's own group, so nothing else takes it down when the server
 * exits or is signalled — and the in-process timeout dies with the server.
 */
export function killLiveChildren(): void {
  for (const pid of liveChildren) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  liveChildren.clear();
}

/** Temp paths (dirs or files) to delete if the server dies before its `finally` blocks run. */
const liveTemps = new Set<string>();

/**
 * Register a path this process created so SIGINT/SIGTERM/exit removes it
 * (`process.exit` in a signal handler skips pending `finally` blocks). Only
 * track paths we created: the sweep is a recursive force remove.
 */
export function trackTemp(p: string): void {
  liveTemps.add(p);
  installExitHooks();
}

export function untrackTemp(p: string): void {
  liveTemps.delete(p);
}

function sweepTemps(): void {
  for (const p of liveTemps) {
    try {
      fs.rmSync(p, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
  liveTemps.clear();
}

export function installExitHooks(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  process.once("exit", () => {
    killLiveChildren();
    sweepTemps();
  });
  process.once("SIGINT", () => {
    killLiveChildren();
    sweepTemps();
    process.exit(130);
  });
  process.once("SIGTERM", () => {
    killLiveChildren();
    sweepTemps();
    process.exit(143);
  });
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /**
   * Optional line-oriented observers. Invoked once per complete line (newline
   * stripped) as data arrives, and once more on process close for any trailing
   * non-empty fragment. Exceptions thrown by the callbacks are swallowed so a
   * buggy observer can't crash the child-process pipeline.
   */
  onStdoutLine?: (line: string) => void;
  /** Aborting kills the child's process group, like a timeout, and rejects with `CommandAbortedError`. */
  signal?: AbortSignal;
}

/** Thrown by `run()` when `RunOptions.signal` aborted and the child was killed. */
export class CommandAbortedError extends Error {
  constructor(cmd: string, args: string[]) {
    super(`Command aborted: ${cmd} ${args.join(" ")}`);
    this.name = "CommandAbortedError";
  }
}

/**
 * Spawn a command and capture stdout/stderr. Never throws on non-zero exit —
 * caller inspects exitCode. Throws only for spawn errors (ENOENT etc.) and
 * timeouts.
 */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // Renovate and its validator load `config.js` (or whatever
    // RENOVATE_CONFIG_FILE names) from their working directory as global
    // config, executing it. A caller that names no `cwd` gets a fresh,
    // private, empty one instead of the server's own (often a project root).
    // A relative binary override still resolves against the server's cwd.
    const scratchCwd = opts.cwd ? undefined : fs.mkdtempSync(path.join(tmpdir(), "renovate-mcp-cwd-"));
    if (scratchCwd) trackTemp(scratchCwd);
    const removeScratch = () => {
      if (!scratchCwd) return;
      fs.rmSync(scratchCwd, { recursive: true, force: true });
      untrackTemp(scratchCwd);
    };
    if (scratchCwd && !path.isAbsolute(cmd) && /[\\/]/.test(cmd)) cmd = path.resolve(cmd);
    // `detached` makes the child a process-group leader so a timeout can kill
    // the whole group — Renovate spawns git and package-manager children that
    // would otherwise outlive it.
    const child = spawn(cmd, args, {
      cwd: opts.cwd ?? scratchCwd,
      // The service bearer token, the write token and the OAuth secrets are ours alone; no child gets them
      // (a push carries the write token as a git config header, not under this name).
      env: {
        ...process.env,
        ...opts.env,
        RENOVATE_MCP_AUTH_TOKEN: undefined,
        RENOVATE_MCP_WRITE_TOKEN: undefined,
        RENOVATE_MCP_OAUTH_CLIENT_SECRET: undefined,
        RENOVATE_MCP_OAUTH_SIGNING_KEY: undefined,
      },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const pid = child.pid;
    if (pid !== undefined) {
      liveChildren.add(pid);
      installExitHooks();
    }

    const stdoutBuf = new TailBuffer();
    const stderrBuf = new TailBuffer();
    let stdoutLineBuf = "";
    let timer: NodeJS.Timeout | undefined;
    let killed = false;
    let aborted = false;

    const killGroup = () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };

    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        killed = true;
        killGroup();
      }, opts.timeoutMs);
    }

    const onAbort = () => {
      aborted = true;
      killGroup();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });

    const emitLines = (
      chunk: string,
      buf: string,
      cb: ((line: string) => void) | undefined,
    ): string => {
      if (!cb) return "";
      const combined = buf + chunk;
      const parts = combined.split(/\r?\n/);
      const trailing = parts.pop() ?? "";
      for (const line of parts) {
        try {
          cb(line);
        } catch {
          // never let an observer crash the pipeline
        }
      }
      // A newline-free stream must not grow the partial-line buffer unbounded.
      return trailing.length > MAX_LINE_BYTES ? trailing.slice(-MAX_LINE_BYTES) : trailing;
    };

    // Decode per stream, not per chunk: a multi-byte character split across
    // two pipe chunks would otherwise come out as U+FFFD.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf.push(chunk);
      stdoutLineBuf = emitLines(chunk, stdoutLineBuf, opts.onStdoutLine);
    });
    child.stderr.on("data", (chunk: string) => {
      stderrBuf.push(chunk);
    });
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (pid !== undefined) liveChildren.delete(pid);
      removeScratch();
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (pid !== undefined) liveChildren.delete(pid);
      removeScratch();
      // Flush trailing partial lines (output that didn't end with a newline).
      if (stdoutLineBuf && opts.onStdoutLine) {
        try {
          opts.onStdoutLine(stdoutLineBuf);
        } catch {
          // ignore
        }
      }
      opts.signal?.removeEventListener("abort", onAbort);
      if (aborted) {
        reject(new CommandAbortedError(cmd, args));
        return;
      }
      if (killed) {
        reject(new CommandTimeoutError(opts.timeoutMs!, cmd, args));
        return;
      }
      const stdout = stdoutBuf.join();
      const stderr = stderrBuf.join();
      resolve({
        stdout,
        stderr,
        exitCode: code ?? -1,
        // Renovate's logger writes to stdout (its bunyan stream), so the
        // warning lives there on a real run; stderr is kept for wrappers.
        runtimeWarnings: detectRuntimeWarnings(`${stderr}\n${stdout}`),
        truncated: stdoutBuf.truncated || stderrBuf.truncated,
      });
    });

    child.stdin.end();
  });
}

export interface ResolvedRenovateTool {
  /** Process to spawn. */
  cmd: string;
  /** Args prepended to the caller's args (e.g., the JS file path when `cmd` is `node`). */
  prefixArgs: string[];
  /** Where the binary came from — drives setup-status messaging. */
  source: "env" | "bundled" | "path";
  /**
   * Raw user-visible identifier for the resolved binary. For `env` it's the
   * env-var value (often an absolute path); for `bundled` and `path` it's the
   * tool name. Callers compose this with `source` when rendering a label —
   * keeping it raw avoids producing nested parens in error messages like
   * `MISSING — <err> (<command>)`.
   */
  command: string;
}

/**
 * Locate the JS entry-point for one of Renovate's CLI tools inside the
 * `renovate` npm package shipped as a runtime dep. Returns `null` if the
 * package can't be resolved or its `bin` field doesn't list the tool —
 * callers fall back to PATH lookup so a user with a deliberately broken
 * `renovate` install (or an unusual install topology that hides it from
 * `require.resolve`) still has an escape hatch.
 */
export function resolveBundledBinary(tool: "renovate" | "renovate-config-validator"): string | null {
  try {
    const pkgPath = requireFromHere.resolve("renovate/package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { bin?: Record<string, string> };
    const binEntry = pkg.bin?.[tool];
    if (typeof binEntry !== "string") return null;
    const binAbs = path.join(path.dirname(pkgPath), binEntry);
    if (!fs.existsSync(binAbs)) return null;
    return binAbs;
  } catch {
    return null;
  }
}

/**
 * Resolve how to invoke a Renovate CLI tool. Resolution order:
 *   1. `RENOVATE_BIN` / `RENOVATE_CONFIG_VALIDATOR_BIN` env override — if set,
 *      always wins (even if it points at a broken path; we surface the spawn
 *      error rather than silently falling through).
 *   2. Bundled binary — the `renovate` package is a runtime dep, so its
 *      `bin/renovate.js` / `bin/config-validator.js` ship with the install.
 *      Spawned as `node <jsPath>` to sidestep shebang/permission concerns.
 *   3. Bare tool name on `PATH` — last-resort fallback for the unusual case
 *      where the bundled lookup fails (e.g. a corrupted node_modules). Only
 *      manually tested; unit-testing this branch would require monkey-patching
 *      `require.resolve` to fake a bundled-lookup failure.
 */
export function resolveRenovateTool(
  tool: "renovate" | "renovate-config-validator",
): ResolvedRenovateTool {
  const envKey = tool === "renovate" ? "RENOVATE_BIN" : "RENOVATE_CONFIG_VALIDATOR_BIN";
  const envValue = process.env[envKey];
  if (envValue) {
    return { cmd: envValue, prefixArgs: [], source: "env", command: envValue };
  }
  const bundled = resolveBundledBinary(tool);
  if (bundled) {
    return { cmd: process.execPath, prefixArgs: [bundled], source: "bundled", command: tool };
  }
  return { cmd: tool, prefixArgs: [], source: "path", command: tool };
}

/**
 * Message for a `CommandTimeoutError`: the binary ran but exceeded its budget,
 * so the missing-binary hints (env override, check_setup) would mislead.
 */
export function formatTimeoutError(
  tool: "renovate" | "renovate-config-validator",
  err: CommandTimeoutError,
): string {
  const hint =
    tool === "renovate"
      ? "Raise `timeoutMs` (max 15 minutes) or narrow the run with `dryRunMode: \"extract\"`."
      : "Retry; if it keeps timing out, the config may be extremely large or the machine overloaded.";
  return `\`${tool}\` timed out after ${err.timeoutMs} ms and was killed. ${hint}`;
}

/** `RENOVATE_MCP_GIT_BIN` (test hook) or `git`. */
export function gitBin(): string {
  return process.env.RENOVATE_MCP_GIT_BIN || "git";
}

/**
 * Centralized message for when a Renovate CLI binary can't be spawned (ENOENT,
 * permission denied, etc.). Used by all tools that shell out so users get
 * consistent, actionable hints instead of raw spawn errors. Renovate ships
 * bundled with the server, so the most likely cause of failure here is a
 * deliberately broken `RENOVATE_BIN` override or a corrupted install.
 */
export function formatMissingBinaryError(
  tool: "renovate" | "renovate-config-validator" | "git",
  cause: Error,
): string {
  if (tool === "git") {
    return `Failed to run \`git\`: ${cause.message}. Service mode needs \`git\` on PATH to fetch repositories. Call the \`check_setup\` tool for a full diagnostic.`;
  }
  const envKey = tool === "renovate" ? "RENOVATE_BIN" : "RENOVATE_CONFIG_VALIDATOR_BIN";
  return [
    `Failed to run \`${tool}\`: ${cause.message}.`,
    `Renovate ships bundled with renovate-mcp; if the bundled binary fails to load, set ${envKey} to a working binary or reinstall renovate-mcp.`,
    "Call the `check_setup` tool for a full diagnostic.",
  ].join(" ");
}
