import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeFakeGit, startService, type ServiceSession } from "../helpers/serviceSession.js";

type Result = { isError?: boolean; content: Array<{ type: string; text: string }> };
const text = (r: Result) => r.content.map((c) => c.text).join("\n");
const LEAK = /renovate-mcp-fetch-|renovate-mcp-copy|renovate-mcp-dryrun-|renovate-mcp-report-|renovate-mcp-hostrules-|\/tmp\/|\/var\/folders\//;

// Dumps argv, cwd and the config Renovate would read in its cwd; writes a
// report naming its cwd. A `FAIL` file in the repo makes it print every path
// it knows to stderr and exit 1, so the logTail path is exercised too.
const FAKE_RENOVATE = `
import { writeFileSync, readFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("43.0.0\\n");
  process.exit(0);
}
const cfg = existsSync("renovate.json") ? readFileSync("renovate.json", "utf8") : null;
writeFileSync(process.env.FAKE_RENOVATE_ARGV_DUMP, JSON.stringify({ argv: args, cwd: process.cwd(), config: cfg }));
const sleepMs = Number(process.env.FAKE_RENOVATE_SLEEP_MS || 0);
if (sleepMs > 0) {
  process.getBuiltinModule("node:fs").writeSync(1, JSON.stringify({ msg: "Working in " + process.cwd() }) + "\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, sleepMs);
}
const report = args.find((a) => a.startsWith("--report-path=")).slice("--report-path=".length);
if (existsSync("FAIL")) {
  process.stderr.write("cwd " + process.cwd() + " report " + report + " config " + process.env.RENOVATE_CONFIG_FILE + "\\n");
  const os = process.getBuiltinModule("node:os");
  const fs = process.getBuiltinModule("node:fs");
  process.stderr.write("cache " + process.env.RENOVATE_CACHE_DIR + "/repository/x.json home " + os.homedir() + "/.npmrc\\n");
  process.stderr.write("tmp " + os.tmpdir() + "/renovate real " + fs.realpathSync(os.tmpdir()) + "/x bin " + process.argv[1] + "\\n");
  process.stderr.write("template /tmpl/foo kept\\n");
  process.exit(1);
}
// FAKE_RENOVATE_PACKAGE_FILES=n: n package files of 20 deps each; every FAKE_RENOVATE_UPDATE_EVERY-th file has one update.
const files = Number(process.env.FAKE_RENOVATE_PACKAGE_FILES || 0);
const every = Number(process.env.FAKE_RENOVATE_UPDATE_EVERY || 10);
const npm = Array.from({ length: files }, (_, i) => ({
  packageFile: "pkg-" + i + "/package.json",
  deps: Array.from({ length: 20 }, (_, j) => ({
    depName: "dep-" + i + "-" + j,
    currentValue: "1.0.0",
    datasource: "npm",
    updates: j === 0 && i % every === 0 ? [{ newVersion: "2.0.0", newValue: "2.0.0", updateType: "major" }] : [],
  })),
}));
writeFileSync(report, JSON.stringify({ repositories: { local: { cwd: process.cwd(), packageFiles: files ? { npm } : {} } } }));
`;

let root: string;
let argvDump: string;
let baseEnv: NodeJS.ProcessEnv;
const CACHE_DIR = "/opt/it-renovate-cache";

async function service(env: NodeJS.ProcessEnv = {}) {
  const s = await startService({ ...baseEnv, ...env });
  const callRaw = (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) =>
    s.request<Result>("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  const call = async (name: string, args: Record<string, unknown>): Promise<Result> => {
    const r = await callRaw(name, args);
    if (r.error) throw new Error(JSON.stringify(r.error));
    return r.result!;
  };
  return { s, call, callRaw };
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "svc-dry-run-"));
  const src = path.join(root, "src");
  await mkdir(path.join(src, "acme/app"), { recursive: true });
  await mkdir(path.join(src, "acme/fail"), { recursive: true });
  await writeFile(path.join(src, "acme/app/renovate.json"), '{"extends":["config:recommended"]}');
  await writeFile(path.join(src, "acme/app/package.json"), '{"name":"app","version":"1.0.0"}');
  await writeFile(path.join(src, "acme/fail/FAIL"), "");
  const fake = path.join(root, "fake-renovate.mjs");
  await writeFile(fake, `#!${process.execPath}\n${FAKE_RENOVATE}`);
  await chmod(fake, 0o755);
  argvDump = path.join(root, "argv.json");
  baseEnv = {
    RENOVATE_MCP_GIT_BIN: await makeFakeGit(root),
    FAKE_GIT_SOURCE: src,
    RENOVATE_BIN: fake,
    FAKE_RENOVATE_ARGV_DUMP: argvDump,
    GITHUB_TOKEN: "ghp_it",
    RENOVATE_TOKEN: "rt_it",
    RENOVATE_CACHE_DIR: CACHE_DIR,
  };
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await rm(argvDump, { force: true });
});

describe("service dry_run", () => {
  let svc: Awaited<ReturnType<typeof service>>;
  beforeAll(async () => {
    svc = await service();
  });
  afterAll(async () => {
    await svc?.s.close();
  });

  it("forces platform=local although RENOVATE_PLATFORM is github", async () => {
    const r = await svc.call("dry_run", { repo: "acme/app" });
    const dump = JSON.parse(await readFile(argvDump, "utf8"));
    expect(dump.argv).toContain("--platform=local");
    expect(dump.argv.join(" ")).not.toMatch(/--platform=github|--token/);
    expect(dump.cwd).toMatch(/renovate-mcp-/);
    expect(r.isError).toBeFalsy();
    const summary = JSON.parse(text(r));
    expect(summary).toMatchObject({ ok: true, platformSource: "service", effectivePlatform: "local", configSource: "repo" });
    expect(summary.report.repositories.local.cwd).toBe("acme/app");
    expect(JSON.stringify(summary.warnings ?? [])).not.toContain("RENOVATE_PLATFORM");
    expect(JSON.stringify(r)).not.toMatch(LEAK);
  });

  it("names no server path on a failed run either", async () => {
    const r = await svc.call("dry_run", { repo: "acme/fail" });
    expect(r.isError).toBe(true);
    const summary = JSON.parse(text(r));
    expect(summary.logTail).toContain("cwd acme/fail");
    expect(summary.logTail).toContain("cache <renovate-cache>/repository/x.json home <home>/.npmrc");
    expect(summary.logTail).toContain("tmp <tmp>/renovate real <tmp>/x bin renovate");
    expect(summary.logTail).toContain("template /tmpl/foo kept");
    // The kept probe contains "/tmp", which is tmpdir() on Linux: drop it before the leak check.
    const all = JSON.stringify(r).replace("/tmpl/foo", "");
    expect(all).not.toMatch(LEAK);
    for (const p of [CACHE_DIR, homedir(), tmpdir(), realpathSync(tmpdir()), baseEnv.RENOVATE_BIN!]) {
      expect(all).not.toContain(p);
    }
  });

  const sampleValue: Record<string, unknown> = {
    platform: "github",
    endpoint: "https://ghe.example.com/api/v3/",
    token: "t",
    repository: "acme/app",
    hostRules: [{ matchHost: "x.example", token: "t" }],
    reportOutputPath: "/tmp/report.json",
    baseBranches: ["main"],
    presetPlatform: "github",
    readConfigFromBaseBranch: true,
    repoPath: "/etc",
  };
  it.each(Object.keys(sampleValue))("rejects the removed input %s", async (key) => {
    const r = await svc.callRaw("dry_run", { repo: "acme/app", [key]: sampleValue[key] });
    expect(r.error ?? r.result?.isError).toBeTruthy();
    expect(existsSync(argvDump)).toBe(false);
  });

  it("has none of the removed inputs in its schema", async () => {
    const r = await svc.s.request<{ tools: Array<{ name: string; description: string; inputSchema: unknown }> }>("tools/list");
    const tool = r.result!.tools.find((t) => t.name === "dry_run")!;
    const props = Object.keys((tool.inputSchema as { properties: Record<string, unknown> }).properties);
    for (const key of Object.keys(sampleValue)) expect(props).not.toContain(key);
    expect(props).toEqual(expect.arrayContaining(["repo", "ref", "configContent"]));
    expect(tool.description).not.toMatch(/repoPath|reportOutputPath|presetPlatform|`platform`|`token`/);
  });

  it("runs a configContent draft", async () => {
    const draft = { extends: ["config:best-practices"], labels: ["deps"] };
    const r = await svc.call("dry_run", { repo: "acme/app", configContent: draft });
    expect(r.isError).toBeFalsy();
    const dump = JSON.parse(await readFile(argvDump, "utf8"));
    expect(JSON.parse(dump.config)).toEqual(draft);
    const summary = JSON.parse(text(r));
    expect(summary.configSource).toBe("input");
    expect(summary.report.repositories.local.cwd).toBe("acme/app");
    expect(JSON.stringify(r)).not.toMatch(LEAK);
  });

  it("streams progress before the result", async () => {
    const res = await svc.callRaw("dry_run", { repo: "acme/app" }, { progressToken: "p1" });
    expect(res.result?.isError).toBeFalsy();
    const progress = res.notifications.filter((n) => n.method === "notifications/progress");
    expect(progress.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(progress)).not.toMatch(LEAK);
  });
});

describe("service dry_run concurrency", () => {
  it("refuses the run over the cap and frees the slot", async () => {
    const svc = await service({ RENOVATE_MCP_MAX_CONCURRENT_RUNS: "1", FAKE_RENOVATE_SLEEP_MS: "1500" });
    try {
      const first = svc.call("dry_run", { repo: "acme/app" });
      await sleep(500);
      const second = await svc.call("dry_run", { repo: "acme/app" });
      expect(second.isError).toBe(true);
      expect(text(second)).toBe("Service is busy: 1 dry runs are already in flight. Retry shortly.");
      expect((await first).isError).toBeFalsy();
      expect((await svc.call("dry_run", { repo: "acme/app" })).isError).toBeFalsy();
    } finally {
      await svc.s.close();
    }
  });
});

describe("service dry_run progress", () => {
  it("names the repo, not the clone, in a logged message", async () => {
    const svc = await service({ FAKE_RENOVATE_SLEEP_MS: "7000" });
    try {
      const res = await svc.callRaw("dry_run", { repo: "acme/app" }, { progressToken: "p2" });
      expect(res.result?.isError).toBeFalsy();
      const progress = JSON.stringify(res.notifications.filter((n) => n.method === "notifications/progress"));
      expect(progress).toContain("Working in acme/app");
      expect(progress).not.toMatch(LEAK);
    } finally {
      await svc.s.close();
    }
  }, 60_000);
});

describe("service dry_run spawn error", () => {
  it("names no binary path when RENOVATE_BIN vanished after startup", async () => {
    const bin = path.join(root, "vanishing-renovate.mjs");
    await copyFile(baseEnv.RENOVATE_BIN!, bin);
    await chmod(bin, 0o755);
    const svc = await service({ RENOVATE_BIN: bin });
    try {
      await rm(bin);
      const r = await svc.call("dry_run", { repo: "acme/app" });
      expect(r.isError).toBe(true);
      expect(text(r)).toContain("Failed to run `renovate`: spawn renovate ENOENT");
      expect(text(r)).toContain("set RENOVATE_BIN to a working binary");
      expect(JSON.stringify(r)).not.toContain(bin);
      expect(JSON.stringify(r)).not.toMatch(LEAK);
    } finally {
      await svc.s.close();
    }
  });
});

describe("service dry_run report size (ADR-0014)", () => {
  it("narrows an oversized report to the deps with updates", async () => {
    const svc = await service({ RENOVATE_MCP_MAX_REPORT_BYTES: "8000", FAKE_RENOVATE_PACKAGE_FILES: "50" });
    try {
      const r = await svc.call("dry_run", { repo: "acme/app" });
      expect(r.isError).toBeFalsy();
      expect(Buffer.byteLength(text(r))).toBeLessThanOrEqual(8000);
      const summary = JSON.parse(text(r));
      expect(summary.reportScope).toBe("updates");
      expect(summary.warnings[0]).toContain("over this service's limit of 8000 bytes");
      const files = summary.report.repositories.local.packageFiles.npm;
      expect(files.map((f: { packageFile: string }) => f.packageFile)).toEqual(
        [0, 10, 20, 30, 40].map((i) => `pkg-${i}/package.json`),
      );
      expect(files[0].deps).toEqual([expect.objectContaining({ depName: "dep-0-0" })]);
    } finally {
      await svc.s.close();
    }
  });

  it("returns an index when even the updates do not fit, and narrows with packageFiles", async () => {
    const svc = await service({
      RENOVATE_MCP_MAX_REPORT_BYTES: "4096",
      FAKE_RENOVATE_PACKAGE_FILES: "50",
      FAKE_RENOVATE_UPDATE_EVERY: "1",
    });
    try {
      const r = await svc.call("dry_run", { repo: "acme/app" });
      expect(r.isError).toBeFalsy();
      const summary = JSON.parse(text(r));
      expect(summary.ok).toBe(true);
      expect(summary.report).toMatchObject({
        omitted: true,
        maxBytes: 4096,
        repoCount: 1,
        depCount: 1000,
        updateCount: 50,
        packageFileCount: 50,
      });
      expect(summary.report.packageFiles[0]).toEqual({ manager: "npm", packageFile: "pkg-0/package.json", deps: 20, updates: 1 });
      expect(summary.warnings[0]).toContain("run dry_run again with `packageFiles`");

      const diff = await svc.call("dry_run_diff", { before: summary, after: summary });
      expect(diff.isError).toBe(true);
      expect(text(diff)).toContain("left the report out");
      const explain = await svc.call("explain_dependency", { report: summary, depName: "dep-0-0" });
      expect(explain.isError).toBe(true);
      expect(text(explain)).toContain("left the report out");

      const narrow = await svc.call("dry_run", {
        repo: "acme/app",
        reportScope: "updates",
        packageFiles: ["pkg-1/", "pkg-2/package.json"],
      });
      const narrowed = JSON.parse(text(narrow));
      expect(narrowed.reportScope).toBe("updates");
      expect(narrowed.packageFiles).toEqual(["pkg-1/", "pkg-2/package.json"]);
      expect(narrowed.report.repositories.local.packageFiles.npm.map((f: { packageFile: string }) => f.packageFile)).toEqual([
        "pkg-1/package.json",
        "pkg-2/package.json",
      ]);
      expect(narrowed.warnings ?? []).toEqual([]);
    } finally {
      await svc.s.close();
    }
  });
});
