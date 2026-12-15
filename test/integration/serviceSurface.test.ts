import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeFakeGit, startService, type ServiceSession } from "../helpers/serviceSession.js";
import { startServer, type McpSession } from "../helpers/mcpSession.js";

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
async function gitDumpCount(): Promise<number> {
  return (await readFile(dump, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "svc-surface-"));
  dump = path.join(root, "dump.log");
  await mkdir(path.join(root, "src"), { recursive: true });
  await writeFile(dump, "");
  const gitBin = await makeFakeGit(root);
  s = await startService({
    RENOVATE_MCP_GIT_BIN: gitBin,
    FAKE_GIT_SOURCE: path.join(root, "src"),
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

const initParams = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "t", version: "0" },
};

const sampleArgs: Record<string, Record<string, string>> = {
  "design-renovate-config": { intent: "automerge patches" },
  "debug-package-rule": { depName: "lodash" },
  "author-custom-manager": { description: "docker tags from Dockerfiles" },
  "onboard-repo": {},
  "check-config-after-upgrade": { fromVersion: "41.0.0", toVersion: "44.0.0" },
};

describe("service surface", () => {
  it("offers every tool except write_config", async () => {
    const list = async (x: { request: ServiceSession["request"] }) =>
      (await x.request<{ tools: { name: string }[] }>("tools/list")).result!.tools.map((t) => t.name).sort();
    const stdioNames = await list(stdio as unknown as { request: ServiceSession["request"] });
    const names = await list(s);
    expect(names).toEqual(stdioNames.filter((n) => n !== "write_config"));
    expect(names).toHaveLength(18);
  });

  it("check_setup reports the service", async () => {
    const t = text(await call("check_setup", { repo: "other/app" }));
    const payload = JSON.parse(t.slice(t.indexOf("\n{") + 1));
    expect(payload).toMatchObject({
      mode: "service",
      platform: "github",
      cloneHost: "github.com",
      allowlistSet: true,
      authRequired: false,
      git: { found: true, version: "2.99.0" },
      renovate: { found: true },
      renovateConfigValidator: { found: true },
      tokensPresent: { GITHUB_TOKEN: true, RENOVATE_TOKEN: false },
      repo: { name: "other/app", allowed: false },
    });
    for (const gone of ["command", "source", "envOverrides", "renovateEndpoint", "repoContext"]) {
      expect(t, gone).not.toContain(`"${gone}"`);
    }
    expect(t).not.toContain("ghp_it");
    expect(t).not.toMatch(/\/(usr|tmp|home|var|opt|Users)\//);
    expect(await gitDumpCount()).toBe(0);
  });

  it("check_setup flags a malformed repo name and an allowed repo", async () => {
    const bad = JSON.parse(text(await call("check_setup", { repo: "https://x/y" })).split("\n\n").slice(1).join("\n\n"));
    expect(bad.repo.name).toBe("https://x/y");
    expect(bad.repo.error).toContain("`repo`");
    const ok = JSON.parse(text(await call("check_setup", { repo: "acme/app" })).split("\n\n").slice(1).join("\n\n"));
    expect(ok.repo).toEqual({ name: "acme/app", allowed: true });
  });

  it("check_setup rejects repoPath", async () => {
    const r = await callRaw("check_setup", { repoPath: "/tmp/x" });
    expect(r.error !== undefined || r.result?.isError === true).toBe(true);
  });

  it("instructions describe the service", async () => {
    const res = await s.request<{ instructions: string }>("initialize", initParams);
    const body = res.result!.instructions;
    expect(body).toContain("`repo`");
    expect(body).toContain("give the final, validated config to the user to commit");
    for (const gone of ["repoPath", "write_config", "reportPath"]) expect(body).not.toContain(gone);
  });

  it.each(Object.keys(sampleArgs))("prompt %s takes repo and hands the config over", async (name) => {
    const res = await s.request<{ messages: { content: { text: string } }[] }>("prompts/get", {
      name,
      arguments: { ...sampleArgs[name], repo: "acme/app" },
    });
    const body = res.result!.messages[0]!.content.text;
    expect(body).toContain("acme/app");
    for (const gone of ["repoPath", "write_config", "reportPath", "reportOutputPath"]) {
      expect(body).not.toContain(gone);
    }
    expect(body.trimEnd().split("\n").pop()).toContain("this service cannot write files");
  });
});

describe("stdio surface is unchanged", () => {
  it("still offers write_config and repoPath prompts", async () => {
    const tools = (await stdio.request<{ tools: { name: string }[] }>("tools/list")).result!.tools;
    expect(tools.map((t) => t.name)).toContain("write_config");
    const p = await stdio.request<{ messages: { content: { text: string } }[] }>("prompts/get", {
      name: "onboard-repo",
      arguments: { repoPath: "/tmp/x" },
    });
    expect(p.result!.messages[0]!.content.text).toContain("write_config");
  });
});
