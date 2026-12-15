import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtemp, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  resolveRenovateTool,
  formatMissingBinaryError,
  formatTimeoutError,
  run,
  CommandTimeoutError,
  MAX_CAPTURE_BYTES,
  killLiveChildren,
  validatorTimeoutMs,
} from "../../src/lib/renovateCli.js";

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("resolveRenovateTool", () => {
  it("resolves the bundled `renovate` binary when RENOVATE_BIN is unset", () => {
    delete process.env.RENOVATE_BIN;
    const resolved = resolveRenovateTool("renovate");
    // Renovate is a runtime dep, so the bundled lookup should always succeed
    // in the test environment. The returned cmd is `node`, with the JS path
    // prefix-arg pointing at the renovate package's `bin.renovate` entry.
    expect(resolved.source).toBe("bundled");
    expect(resolved.cmd).toBe(process.execPath);
    expect(resolved.prefixArgs).toHaveLength(1);
    expect(resolved.prefixArgs[0]).toMatch(/renovate\/dist\/renovate\.js$/);
    // `command` is the raw tool name — the `(bundled)` label is composed by
    // formatters using `source`, so callers can render hints cleanly without
    // nested parens.
    expect(resolved.command).toBe("renovate");
  });

  it("respects RENOVATE_BIN as an explicit override", () => {
    process.env.RENOVATE_BIN = "/opt/custom/renovate";
    expect(resolveRenovateTool("renovate")).toEqual({
      cmd: "/opt/custom/renovate",
      prefixArgs: [],
      source: "env",
      command: "/opt/custom/renovate",
    });
  });

  it("resolves the bundled validator when RENOVATE_CONFIG_VALIDATOR_BIN is unset", () => {
    delete process.env.RENOVATE_CONFIG_VALIDATOR_BIN;
    const resolved = resolveRenovateTool("renovate-config-validator");
    expect(resolved.source).toBe("bundled");
    expect(resolved.cmd).toBe(process.execPath);
    expect(resolved.prefixArgs[0]).toMatch(/renovate\/dist\/config-validator\.js$/);
    expect(resolved.command).toBe("renovate-config-validator");
  });

  it("respects RENOVATE_CONFIG_VALIDATOR_BIN as an explicit override", () => {
    process.env.RENOVATE_CONFIG_VALIDATOR_BIN = "/opt/custom/validator";
    expect(resolveRenovateTool("renovate-config-validator")).toEqual({
      cmd: "/opt/custom/validator",
      prefixArgs: [],
      source: "env",
      command: "/opt/custom/validator",
    });
  });
});

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(
    path.join(tmpdir(), `rmcp-${path.basename(import.meta.url, ".ts")}-${process.pid}-`),
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function makeScript(contents: string): Promise<string> {
  const file = path.join(dir, "emit.mjs");
  await writeFile(file, `#!/usr/bin/env node\n${contents}\n`);
  await chmod(file, 0o755);
  return file;
}

// Spawns a long-lived grandchild (stdio ignored so it doesn't hold our pipes
// open), prints its pid, then idles until killed.
const GRANDCHILD_SCRIPT = `
  import { spawn } from "node:child_process";
  const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  process.stdout.write(String(gc.pid) + "\\n");
  setInterval(() => {}, 1000);
`;

/** Poll up to 2 s for `pid` to disappear (signal 0 = probe). */
async function expectGone(pid: number): Promise<void> {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      expect((e as NodeJS.ErrnoException).code).toBe("ESRCH");
      return;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`pid ${pid} still alive after 2 s`);
}

describe("run() environment", () => {
  it("never hands RENOVATE_MCP_AUTH_TOKEN to a child", async () => {
    process.env.RENOVATE_MCP_AUTH_TOKEN = "s3cret";
    process.env.RENOVATE_MCP_TEST_KEEP = "kept";
    const res = await run(process.execPath, [
      "-e",
      "process.stdout.write(String(process.env.RENOVATE_MCP_AUTH_TOKEN) + ' ' + process.env.RENOVATE_MCP_TEST_KEEP)",
    ]);
    expect(res.stdout).toBe("undefined kept");
  });
});

describe("run() streaming observers", () => {
  it("emits stdout lines split on newline (including chunks that split a line)", async () => {
    // Small sleeps force the runtime to deliver the stdout in two `data`
    // events so we also exercise the cross-chunk buffering.
    const script = await makeScript(`
      process.stdout.write("alpha\\nbeta");
      await new Promise(r => setTimeout(r, 30));
      process.stdout.write("-continued\\ngamma\\n");
    `);

    const lines: string[] = [];
    const res = await run(process.execPath, [script], {
      onStdoutLine: (l) => lines.push(l),
    });

    expect(res.exitCode).toBe(0);
    expect(lines).toEqual(["alpha", "beta-continued", "gamma"]);
    expect(res.stdout).toBe("alpha\nbeta-continued\ngamma\n");
    expect(res.truncated).toBe(false);
  });

  it("flushes a trailing non-newline-terminated line on process close", async () => {
    const script = await makeScript(`process.stdout.write("no-newline-here");`);

    const lines: string[] = [];
    await run(process.execPath, [script], {
      onStdoutLine: (l) => lines.push(l),
    });

    expect(lines).toEqual(["no-newline-here"]);
  });

  it("swallows exceptions thrown by observers without losing later lines", async () => {
    const script = await makeScript(`
      process.stdout.write("a\\nb\\nc\\n");
    `);

    const seen: string[] = [];
    await run(process.execPath, [script], {
      onStdoutLine: (l) => {
        seen.push(l);
        if (l === "b") throw new Error("observer boom");
      },
    });

    // All three lines were delivered even though one observer call threw.
    expect(seen).toEqual(["a", "b", "c"]);
  });

  it("populates RunResult.runtimeWarnings when stderr contains the RE2 WARN", async () => {
    const script = await makeScript(`
      process.stderr.write("WARN: RE2 not usable, falling back to RegExp\\n");
      process.stdout.write("99.0.0\\n");
    `);
    const result = await run(process.execPath, [script]);
    expect(result.exitCode).toBe(0);
    expect(result.runtimeWarnings).toHaveLength(1);
    expect(result.runtimeWarnings[0]?.kind).toBe("re2-unusable");
  });

  it("detects the RE2 WARN on stdout, where Renovate's logger writes it", async () => {
    const script = await makeScript(`
      process.stdout.write("WARN: RE2 not usable, falling back to RegExp\\n");
    `);
    const result = await run(process.execPath, [script]);
    expect(result.runtimeWarnings.map((w) => w.kind)).toEqual(["re2-unusable"]);
  });

  it("returns an empty runtimeWarnings array when stderr is clean", async () => {
    const script = await makeScript(`process.stdout.write("ok\\n");`);
    const result = await run(process.execPath, [script]);
    expect(result.runtimeWarnings).toEqual([]);
  });
});

describe("run() timeout and capture cap", () => {
  it("rejects a timeout with CommandTimeoutError carrying timeoutMs", async () => {
    const script = await makeScript(`setInterval(() => {}, 1000);`);

    const err = await run(process.execPath, [script], { timeoutMs: 300 }).catch((e) => e);
    expect(err).toBeInstanceOf(CommandTimeoutError);
    expect((err as CommandTimeoutError).timeoutMs).toBe(300);
    expect((err as Error).message).toContain("timed out after");
  });

  it("kills the whole process group on timeout, not just the direct child", async () => {
    const script = await makeScript(GRANDCHILD_SCRIPT);

    let grandchildPid = 0;
    const err = await run(process.execPath, [script], {
      timeoutMs: 500,
      onStdoutLine: (l) => {
        grandchildPid = Number(l);
      },
    }).catch((e) => e);
    try {
      expect(err).toBeInstanceOf(CommandTimeoutError);
      expect(grandchildPid).toBeGreaterThan(0);
      await expectGone(grandchildPid);
    } finally {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // already gone — the expected outcome
      }
    }
  });

  it("caps captured stdout at 4 MiB (keeps the tail) while observers still see every line", async () => {
    // 6144 lines × 1 KiB = 6 MiB.
    const script = await makeScript(`
      const line = "x".repeat(1023) + "\\n";
      process.stdout.write(line.repeat(6144));
    `);

    let lines = 0;
    const res = await run(process.execPath, [script], {
      onStdoutLine: () => {
        lines += 1;
      },
    });

    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(true);
    expect(res.stdout.length).toBeLessThanOrEqual(MAX_CAPTURE_BYTES);
    expect(res.stdout.endsWith("x\n")).toBe(true);
    expect(lines).toBe(6144);
  });

  it("caps the partial-line buffer at 1 MiB when a stream never emits a newline", async () => {
    // 3 MiB with no newline: the observer still gets the (capped) tail on close.
    const script = await makeScript(`process.stdout.write("y".repeat(3 * 1024 * 1024));`);

    const lines: string[] = [];
    const res = await run(process.execPath, [script], {
      onStdoutLine: (l) => lines.push(l),
    });

    expect(res.exitCode).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.length).toBe(1024 * 1024);
  });
});

describe("killLiveChildren", () => {
  it("takes down a running child's whole process group and lets the pending run() settle", async () => {
    const script = await makeScript(GRANDCHILD_SCRIPT);

    let gotPid: (pid: number) => void = () => {};
    const grandchildPid = new Promise<number>((r) => {
      gotPid = r;
    });
    // No timeout: only killLiveChildren() can end this run.
    const pending = run(process.execPath, [script], {
      onStdoutLine: (l) => gotPid(Number(l)),
    });
    const pid = await grandchildPid;
    try {
      expect(pid).toBeGreaterThan(0);
      killLiveChildren();

      // Signal death, not a timeout: run() resolves (exit code -1 for a
      // null status) instead of rejecting.
      const res = await pending;
      expect(res.exitCode).toBe(-1);
      await expectGone(pid);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already gone — the expected outcome
      }
    }
  });
});

describe("validatorTimeoutMs", () => {
  it("defaults to 30 s and honours only a positive integer RENOVATE_MCP_VALIDATOR_TIMEOUT_MS", () => {
    delete process.env.RENOVATE_MCP_VALIDATOR_TIMEOUT_MS;
    expect(validatorTimeoutMs()).toBe(30_000);
    process.env.RENOVATE_MCP_VALIDATOR_TIMEOUT_MS = "500";
    expect(validatorTimeoutMs()).toBe(500);
    for (const bad of ["", "abc", "0", "-5", "1.5"]) {
      process.env.RENOVATE_MCP_VALIDATOR_TIMEOUT_MS = bad;
      expect(validatorTimeoutMs(), `value ${JSON.stringify(bad)}`).toBe(30_000);
    }
  });
});

describe("formatTimeoutError", () => {
  it("names the tool and the budget, and points dry_run callers at timeoutMs", () => {
    const msg = formatTimeoutError("renovate", new CommandTimeoutError(300_000, "renovate", []));
    expect(msg).toContain("timed out after 300000 ms");
    expect(msg).toContain("timeoutMs");
    expect(msg).not.toContain("check_setup");
  });

  it("does not suggest a timeout input for the validator (there is none)", () => {
    const msg = formatTimeoutError(
      "renovate-config-validator",
      new CommandTimeoutError(30_000, "renovate-config-validator", []),
    );
    expect(msg).toContain("renovate-config-validator");
    expect(msg).toContain("timed out after 30000 ms");
    expect(msg).not.toContain("timeoutMs");
  });
});

describe("formatMissingBinaryError", () => {
  it("names the tool, the env var, mentions the bundled fallback, and points at check_setup", () => {
    const msg = formatMissingBinaryError(
      "renovate",
      new Error("spawn renovate ENOENT"),
    );
    expect(msg).toContain("renovate");
    expect(msg).toContain("RENOVATE_BIN");
    expect(msg).toContain("check_setup");
    expect(msg).toContain("bundled");
    expect(msg).toContain("spawn renovate ENOENT");
  });

  it("references RENOVATE_CONFIG_VALIDATOR_BIN for the validator tool", () => {
    const msg = formatMissingBinaryError(
      "renovate-config-validator",
      new Error("spawn ENOENT"),
    );
    expect(msg).toContain("RENOVATE_CONFIG_VALIDATOR_BIN");
  });

  it("tells service mode to put git on PATH", () => {
    expect(formatMissingBinaryError("git", new Error("spawn git ENOENT"))).toBe(
      "Failed to run `git`: spawn git ENOENT. Service mode needs `git` on PATH to fetch repositories. Call the `check_setup` tool for a full diagnostic.",
    );
  });
});

describe("signal cleanup of tracked temp paths", () => {
  const distUrl = pathToFileURL(path.resolve("dist/lib/renovateCli.js")).href;

  function spawnChild(script: string) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const ready = new Promise<string>((resolve) => {
      let buf = "";
      child.stdout.on("data", (d) => {
        buf += d;
        if (buf.includes("\n")) resolve(buf.trim());
      });
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on("exit", (code, signal) => resolve({ code, signal })),
    );
    return { child, ready, exited };
  }

  it("removes tracked temp paths on SIGTERM", async () => {
    const { child, ready, exited } = spawnChild(
      `import fs from "node:fs"; import os from "node:os"; import path from "node:path";
       import { trackTemp } from ${JSON.stringify(distUrl)};
       const d = fs.mkdtempSync(path.join(os.tmpdir(), "renovate-mcp-sigtest-"));
       fs.writeFileSync(path.join(d, "f"), "x");
       trackTemp(d);
       console.log(d);
       setInterval(() => {}, 1000);`,
    );
    const dir = await ready;
    expect(existsSync(dir)).toBe(true);
    child.kill("SIGTERM");
    const { code, signal } = await exited;
    expect(code).toBe(143);
    expect(signal).toBeNull();
    expect(existsSync(dir)).toBe(false);
  });

  it("exits cleanly on SIGTERM with nothing tracked", async () => {
    const { child, ready, exited } = spawnChild(
      `import { trackTemp, untrackTemp } from ${JSON.stringify(distUrl)};
       trackTemp("/nonexistent/renovate-mcp-x"); untrackTemp("/nonexistent/renovate-mcp-x");
       console.log("ready");
       setInterval(() => {}, 1000);`,
    );
    await ready;
    child.kill("SIGTERM");
    const { code } = await exited;
    expect(code).toBe(143);
  });
});
