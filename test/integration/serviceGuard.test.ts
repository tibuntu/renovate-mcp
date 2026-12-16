import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeFakeGit, startService, type ServiceSession } from "../helpers/serviceSession.js";

// The service-mode contract: no server path, no credential, no host choice in any input.
// A new service-mode input that trips this guard must be justified against that rule
// (docs/development.md#guard-tests), not added to an allowlist here.
const FORBIDDEN = ["repoPath", "configPath", "reportPath", "logPath", "reportOutputPath", "presetsPath", "token",
  "hostRules", "platform", "endpoint", "presetPlatform", "baseBranches", "readConfigFromBaseBranch"];
const FORBIDDEN_PER_TOOL: Record<string, string[]> = { dry_run: ["repository"] };
// Words that are fine in prose ("a token is set", "the service's platform"); the input names stay checked in schemas.
const PROSE_OK = ["token", "platform", "endpoint"];
const FORBIDDEN_IN_DESCRIPTIONS = [...FORBIDDEN.filter((n) => !PROSE_OK.includes(n)), "write_config"];

type Tool = { name: string; description?: string; inputSchema: Record<string, unknown> };
type Prompt = { name: string; description?: string; arguments?: Array<{ name: string; description?: string }> };
type Result = { isError?: boolean; content: Array<{ type: string; text: string }> };

/** Every key of every `properties` object in a JSON schema, at any depth (anyOf/oneOf/items included). */
function propertyNames(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => propertyNames(n, out));
  else if (node && typeof node === "object") {
    for (const [key, child] of Object.entries(node)) {
      if (key === "properties" && child && typeof child === "object" && !Array.isArray(child)) {
        out.push(...Object.keys(child));
      }
      propertyNames(child, out);
    }
  }
  return out;
}

/** Every object schema (any depth) that declares `properties`. */
function objectSchemas(node: unknown, at: string, out: Array<[string, Record<string, unknown>]> = []) {
  if (Array.isArray(node)) node.forEach((n, i) => objectSchemas(n, `${at}[${i}]`, out));
  else if (node && typeof node === "object") {
    const rec = node as Record<string, unknown>;
    if (rec.properties && typeof rec.properties === "object") out.push([at, rec]);
    for (const [key, child] of Object.entries(rec)) objectSchemas(child, `${at}.${key}`, out);
  }
  return out;
}

function collectDescriptions(node: unknown, at: string, out: Map<string, string>): void {
  if (Array.isArray(node)) node.forEach((child, i) => collectDescriptions(child, `${at}[${i}]`, out));
  else if (node && typeof node === "object") {
    for (const [key, child] of Object.entries(node)) {
      if (key === "description" && typeof child === "string") out.set(`${at}.description`, child);
      else collectDescriptions(child, `${at}.${key}`, out);
    }
  }
}

function forbiddenIn(text: string): string[] {
  return FORBIDDEN_IN_DESCRIPTIONS.filter((w) => new RegExp(`\\b${w}\\b`).test(text));
}

// Writes its pid and blocks for 30 s, so only a kill ends a dry_run early.
const FAKE_RENOVATE = `
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("43.0.0\\n");
  process.exit(0);
}
process.getBuiltinModule("node:fs").writeFileSync(process.env.FAKE_RENOVATE_PID, String(process.pid));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
`;

let root: string;
let serviceTmp: string;
let pidFile: string;
let s: ServiceSession;
// The same service with a write token: write_config is listed and held to the same contract.
let w: ServiceSession;

async function call(name: string, args: Record<string, unknown>): Promise<Result> {
  const r = await s.request<Result>("tools/call", { name, arguments: args });
  if (r.error) throw new Error(JSON.stringify(r.error));
  return r.result!;
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs} ms`);
    await sleep(50);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "svc-guard-"));
  serviceTmp = path.join(root, "tmp");
  await mkdir(serviceTmp);
  const src = path.join(root, "src");
  await mkdir(path.join(src, "acme/app"), { recursive: true });
  await writeFile(path.join(src, "acme/app/renovate.json"), '{"extends":["config:recommended"]}');
  const fake = path.join(root, "fake-renovate.mjs");
  await writeFile(fake, `#!${process.execPath}\n${FAKE_RENOVATE}`);
  await chmod(fake, 0o755);
  pidFile = path.join(root, "renovate.pid");
  const env = {
    TMPDIR: serviceTmp,
    RENOVATE_MCP_GIT_BIN: await makeFakeGit(root),
    FAKE_GIT_SOURCE: src,
    RENOVATE_BIN: fake,
    FAKE_RENOVATE_PID: pidFile,
  };
  s = await startService(env);
  w = await startService({ ...env, RENOVATE_MCP_WRITE_TOKEN: "guard-write-token" });
});

afterAll(async () => {
  await s?.close();
  await w?.close();
  await rm(root, { recursive: true, force: true });
});

describe.each([
  ["read-only", false],
  ["with a write token", true],
])("service-mode contract guard (%s)", (_label, canWrite) => {
  let tools: Tool[];
  let session: ServiceSession;
  // write_config may be named once the service offers it; the removed inputs stay forbidden.
  const forbiddenWords = (text: string) => forbiddenIn(text).filter((word) => !(canWrite && word === "write_config"));
  beforeAll(async () => {
    session = canWrite ? w : s;
    tools = (await session.request<{ tools: Tool[] }>("tools/list")).result!.tools;
  });

  it("finds property names at any depth", () => {
    const schema = {
      properties: {
        a: { anyOf: [{ properties: { b: {} } }, { items: { properties: { c: {} } } }] },
        d: { oneOf: [{ type: "object", properties: { e: {} } }] },
      },
    };
    expect(propertyNames(schema).sort()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("no service-mode schema has a forbidden input", () => {
    // Listed only when the service holds a write token (ADR-0012).
    expect(tools.map((t) => t.name).includes("write_config")).toBe(canWrite);
    const hits = tools.flatMap((t) =>
      propertyNames(t.inputSchema)
        .filter((p) => FORBIDDEN.includes(p) || FORBIDDEN_PER_TOOL[t.name]?.includes(p))
        .map((p) => `${t.name}.${p}`),
    );
    expect(hits).toEqual([]);
  });

  it("service-mode inputs reject unknown keys", () => {
    const loose: string[] = [];
    for (const t of tools) {
      if (t.inputSchema.additionalProperties !== false) loose.push(`${t.name}.inputSchema`);
      for (const [at, schema] of objectSchemas(t.inputSchema, "inputSchema")) {
        const props = schema.properties as Record<string, unknown>;
        if ("repo" in props && schema.additionalProperties !== false) loose.push(`${t.name}.${at}`);
      }
    }
    expect(loose).toEqual([]);
  });

  it("no service-mode description names a removed input", async () => {
    const hits: string[] = [];
    for (const t of tools) {
      const descs = new Map<string, string>([["description", t.description ?? ""]]);
      collectDescriptions(t.inputSchema, "inputSchema", descs);
      for (const [where, text] of descs) {
        for (const w of forbiddenWords(text)) hits.push(`${t.name} ${where}: ${w}`);
      }
      // A service `repo` is a repository name, never a path on the server.
      for (const [at, schema] of objectSchemas(t.inputSchema, "inputSchema")) {
        const repo = (schema.properties as Record<string, { description?: string }>).repo;
        if (repo?.description && /\bpath\b/i.test(repo.description)) {
          hits.push(`${t.name} ${at}.properties.repo.description: "${repo.description}"`);
        }
      }
    }
    const prompts = (await session.request<{ prompts: Prompt[] }>("prompts/list")).result!.prompts;
    for (const p of prompts) {
      for (const w of forbiddenWords(p.description ?? "")) hits.push(`prompt ${p.name} description: ${w}`);
      for (const a of p.arguments ?? []) {
        for (const w of forbiddenWords(a.description ?? "")) hits.push(`prompt ${p.name} ${a.name}: ${w}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("test_package_rules keeps repository", () => {
    const t = tools.find((x) => x.name === "test_package_rules")!;
    expect(propertyNames(t.inputSchema)).toContain("repository");
  });
});

describe("service tool-call log", () => {
  it("logs one line per tool call without input content", async () => {
    const mark = s.stderr.length;
    await call("lint_config", { configContent: { description: "CANARY-INPUT" } });
    await call("read_config", { repo: "acme/app" });
    const lines = s.stderr.slice(mark).split("\n").filter((l) => l.includes(" tool="));
    expect(lines).toEqual([
      expect.stringMatching(/^\[renovate-mcp\] tool=lint_config repo=- ms=\d+ outcome=ok$/),
      expect.stringMatching(/^\[renovate-mcp\] tool=read_config repo=acme\/app ms=\d+ outcome=ok$/),
    ]);
    expect(s.stderr).not.toContain("CANARY-INPUT");
  });

  it("logs outcome=error for an isError result", async () => {
    const mark = s.stderr.length;
    const r = await call("read_config", { repo: "other/app" });
    expect(r.isError).toBe(true);
    const lines = s.stderr.slice(mark).split("\n").filter((l) => l.includes(" tool="));
    expect(lines).toEqual([expect.stringMatching(/^\[renovate-mcp\] tool=read_config repo=other\/app ms=\d+ outcome=error$/)]);
  });

  it("logs repo=- for a repo that is not a repository name", async () => {
    const mark = s.stderr.length;
    await s.request("tools/call", { name: "read_config", arguments: { repo: "../etc CANARY" } });
    const lines = s.stderr.slice(mark).split("\n").filter((l) => l.includes(" tool="));
    expect(lines).toEqual([expect.stringMatching(/^\[renovate-mcp\] tool=read_config repo=- ms=\d+ outcome=\w+$/)]);
    expect(s.stderr).not.toContain("CANARY");
  });
});

describe("service cancellation", () => {
  it("cancels the run when the client disconnects", async () => {
    const ac = new AbortController();
    const pending = s
      .request("tools/call", { name: "dry_run", arguments: { repo: "acme/app" } }, { signal: ac.signal })
      .catch(() => null);
    await waitFor(async () => (await readFile(pidFile, "utf8").catch(() => "")) !== "", 15_000);
    const pid = Number(await readFile(pidFile, "utf8"));
    expect(isAlive(pid)).toBe(true);
    ac.abort();
    await pending;
    await waitFor(() => !isAlive(pid), 5_000);
    await waitFor(
      async () => (await readdir(serviceTmp)).filter((d) => d.startsWith("renovate-mcp-")).length === 0,
      5_000,
    );
  }, 40_000);
});
