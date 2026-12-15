import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeFakeGit, startService, type ServiceSession } from "../helpers/serviceSession.js";
import { startServer, type McpSession } from "../helpers/mcpSession.js";

const RENOVATE_JSON = '{"extends":["config:recommended"],"packageRules":[{"matchPackageNames":["lodash"],"enabled":false}]}';
const MANAGER = {
  customType: "regex",
  managerFilePatterns: ["/Dockerfile/"],
  matchStrings: ["ARG NODE_VERSION=(?<currentValue>.*)"],
  depNameTemplate: "node",
  datasourceTemplate: "node-version",
};

let root: string;
let dump: string;
let s: ServiceSession;
let stdio: McpSession;

type Result = { isError?: boolean; content: Array<{ type: string; text: string }> };

async function callRaw(name: string, args: Record<string, unknown>) {
  return s.request<Result>("tools/call", { name, arguments: args });
}
async function call(name: string, args: Record<string, unknown>): Promise<Result> {
  const r = await callRaw(name, args);
  if (r.error) throw new Error(JSON.stringify(r.error));
  return r.result!;
}
const text = (r: Result) => r.content.map((c) => c.text).join("\n");
async function dumps(): Promise<Array<{ argv: string[]; env: Record<string, string> }>> {
  const raw = await readFile(dump, "utf8").catch(() => "");
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
const gitDumpCount = async () => (await dumps()).length;
const lastGitDump = async () => (await dumps()).at(-1)!;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "svc-repo-tools-"));
  const src = path.join(root, "src");
  await mkdir(path.join(src, "acme/bare"), { recursive: true });
  await mkdir(path.join(src, "acme/app"), { recursive: true });
  await writeFile(path.join(src, "acme/bare/README.md"), "# bare\n");
  await writeFile(path.join(src, "acme/app/renovate.json"), RENOVATE_JSON);
  await writeFile(path.join(src, "acme/app/package.json"), '{"name":"app","version":"1.0.0"}');
  await writeFile(path.join(src, "acme/app/Dockerfile"), "ARG NODE_VERSION=20.0.0\n");
  const gitBin = await makeFakeGit(root);
  dump = path.join(root, "dump.jsonl");
  s = await startService({
    RENOVATE_MCP_GIT_BIN: gitBin,
    FAKE_GIT_SOURCE: src,
    FAKE_GIT_DUMP: dump,
    GITHUB_TOKEN: "ghp_it",
  });
  stdio = await startServer();
});

afterAll(async () => {
  await s?.close();
  await stdio?.close();
  await rm(root, { recursive: true, force: true });
});

const TOOLS = [
  "read_config",
  "resolve_config",
  "explain_config",
  "resolve_config_diff",
  "test_package_rules",
  "explain_paths",
  "preview_custom_manager",
];

describe("service schemas", () => {
  it("name no removed input at any depth and no write_config", async () => {
    const r = await s.request<{ tools: Array<{ name: string; description: string; inputSchema: unknown }> }>("tools/list");
    const tools = r.result!.tools.filter((t) => TOOLS.includes(t.name));
    expect(tools).toHaveLength(TOOLS.length);
    for (const t of tools) {
      const schema = JSON.stringify(t.inputSchema);
      expect(schema, t.name).not.toMatch(/"(repoPath|platform|endpoint)"/);
      expect(t.description, t.name).not.toMatch(/repoPath|platform|endpoint|write_config/);
      expect(schema, t.name).not.toContain("repoPath");
    }
    const diff = tools.find((t) => t.name === "resolve_config_diff")!;
    expect(JSON.stringify(diff.inputSchema)).not.toContain('"additionalProperties":true');
    const trp = tools.find((t) => t.name === "test_package_rules")!;
    expect(JSON.stringify(trp.inputSchema)).toContain('"repository"');
  });
});

describe("service repo tools", () => {
  it("read_config reads the fetched repo and prints its name, not a path", async () => {
    const r = await call("read_config", { repo: "acme/app" });
    expect(JSON.parse(text(r))).toMatchObject({ path: "renovate.json", config: { extends: ["config:recommended"] } });
  });
  it("read_config on a repo without a config names the repo and does not mention write_config", async () => {
    const t = text(await call("read_config", { repo: "acme/bare" }));
    expect(t).toContain("No Renovate configuration found in acme/bare");
    expect(t).not.toContain("write_config");
  });
  it("passes --branch for ref and never puts a token in argv", async () => {
    await call("read_config", { repo: "acme/app", ref: "release/1.x" });
    const { argv, env } = await lastGitDump();
    expect(argv).toEqual(expect.arrayContaining(["--depth", "1", "--branch", "release/1.x", "https://github.com/acme/app.git"]));
    expect(argv.join(" ")).not.toContain("ghp_it");
    expect(env.GIT_ALLOW_PROTOCOL).toBe("https");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });
  it.each([
    ["repoPath", "/etc"],
    ["platform", "gitlab"],
    ["endpoint", "https://x.example/api/v4/"],
  ])("rejects the removed input %s", async (key, value) => {
    await rm(dump, { force: true });
    const r = await callRaw("resolve_config", { repo: "acme/app", [key]: value });
    expect(r.error ?? r.result?.isError).toBeTruthy();
    expect(await gitDumpCount()).toBe(0);
  });
  it("refuses a repo off the allowlist", async () => {
    expect(text(await call("explain_paths", { repo: "other/app" }))).toContain("not on this service's allowlist");
  });
  it.each<[string, Record<string, unknown>]>([
    ["resolve_config", { repo: "acme/app" }],
    ["explain_config", { repo: "acme/app" }],
    ["test_package_rules", { repo: "acme/app", depName: "lodash", repository: "acme/app" }],
    ["explain_paths", { repo: "acme/app" }],
    ["preview_custom_manager", { repo: "acme/app", manager: MANAGER }],
    ["resolve_config_diff", { before: { repo: "acme/app" }, after: { configContent: {} } }],
  ])("%s works on a fetched repo and leaks no path", async (name, args) => {
    const r = await call(name, args);
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r)).not.toMatch(/renovate-mcp-fetch-|\/tmp\/|\/var\/folders\//);
  });
  it("configContent needs no fetch", async () => {
    await rm(dump, { force: true });
    expect((await call("resolve_config", { configContent: { extends: ["config:recommended"] } })).isError).toBeFalsy();
    expect(await gitDumpCount()).toBe(0);
  });
  it("matches the stdio tool run on the same files", async () => {
    const repoPath = path.join(root, "src/acme/app");
    const viaStdio = (await stdio.request<Result>("tools/call", { name: "resolve_config", arguments: { repoPath } })).result!;
    const viaService = await call("resolve_config", { repo: "acme/app" });
    expect(text(viaService)).toBe(text(viaStdio));
  });
});
