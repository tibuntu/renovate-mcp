import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { makeFakeGit, startService, type ServiceSession } from "../helpers/serviceSession.js";
import { startServer, type McpSession } from "../helpers/mcpSession.js";

let root: string;
let canary: string;
let canaryLog: string;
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

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "svc-inline-tools-"));
  canary = path.join(root, "canary.json");
  canaryLog = path.join(root, "canary.log");
  await writeFile(canary, '{"repositories":{"CANARY-REPO":{}}}');
  await writeFile(
    canaryLog,
    JSON.stringify({ repository: "CANARY-REPO", msg: "packageFiles with updates", config: { npm: [] } }) + "\n",
  );
  const src = path.join(root, "src");
  await mkdir(path.join(src, "acme/app"), { recursive: true });
  await writeFile(path.join(src, "acme/app/renovate.json"), '{"extends":["config:recommended"]}');
  const gitBin = await makeFakeGit(root);
  s = await startService({ RENOVATE_MCP_GIT_BIN: gitBin, FAKE_GIT_SOURCE: src, GITHUB_TOKEN: "ghp_it" });
  stdio = await startServer();
});

afterAll(async () => {
  await s?.close();
  await stdio?.close();
  await rm(root, { recursive: true, force: true });
});

const TOOLS = [
  "validate_config",
  "lint_config",
  "migrate_config",
  "suggest_presets",
  "annotate_dry_run",
  "explain_dependency",
  "dry_run_diff",
];
const REMOVED = ["configPath", "reportPath", "logPath", "presetsPath", "repoPath", "platform", "endpoint", "maxFilesIndexed", "maxPresetsIndexed"];

describe("service schemas", () => {
  it("name no removed input", async () => {
    const r = await s.request<{ tools: Array<{ name: string; description: string; inputSchema: unknown }> }>("tools/list");
    const tools = r.result!.tools.filter((t) => TOOLS.includes(t.name));
    expect(tools).toHaveLength(TOOLS.length);
    for (const t of tools) {
      // `platform` is also a global-config key named in validate_config's configType text, so it is checked as an input name only.
      const blob = JSON.stringify([t.description, t.inputSchema]);
      for (const word of REMOVED.filter((w) => w !== "platform")) expect(blob, `${t.name} mentions ${word}`).not.toContain(word);
      expect(blob, t.name).not.toContain("reportOutputPath");
      const props = Object.keys((t.inputSchema as { properties: Record<string, unknown> }).properties);
      for (const word of REMOVED) expect(props, `${t.name} takes ${word}`).not.toContain(word);
    }
  });
  it("keep the stdio schemas", async () => {
    const r = await stdio.request<{ tools: Array<{ name: string; inputSchema: unknown }> }>("tools/list");
    const blob = JSON.stringify(r.result!.tools.filter((t) => TOOLS.includes(t.name)));
    for (const word of ["configPath", "reportPath", "logPath", "presetsPath", "repoPath"]) expect(blob).toContain(word);
  });
});

describe("service mode takes inline content only", () => {
  it.each([
    ["validate_config", { configPath: canary }],
    ["lint_config", { configPath: canary }],
    ["migrate_config", { configPath: canary }],
    ["suggest_presets", { query: "group eslint", presetsPath: tmpdir() }],
    ["annotate_dry_run", { reportPath: canary, configContent: {} }],
    ["annotate_dry_run", { logPath: "LOG", configContent: {} }],
    ["explain_dependency", { reportPath: canary, depName: "x" }],
    ["explain_dependency", { logPath: "LOG", depName: "x" }],
  ])("%s rejects the path input %j", async (name, rawArgs) => {
    const args = JSON.parse(JSON.stringify(rawArgs).replace("LOG", canaryLog));
    const r = await callRaw(name, args);
    expect(r.error ?? r.result?.isError).toBeTruthy();
    expect(JSON.stringify(r)).not.toContain("CANARY-REPO");
  });

  it.each([
    ["annotate_dry_run", { report: { reportPath: "CAN" }, configContent: {} }],
    ["annotate_dry_run", { report: { report: { reportPath: "CAN" } }, configContent: {} }],
    ["explain_dependency", { report: { reportPath: "CAN" }, depName: "x" }],
    ["dry_run_diff", { before: { reportPath: "CAN" }, after: { repositories: {} } }],
    ["dry_run_diff", { before: { logPath: "LOG" }, after: { repositories: {} } }],
    ["dry_run_diff", { before: { report: { reportPath: "CAN" } }, after: { repositories: {} } }],
  ])("%s does not follow the pointer in %j", async (name, rawArgs) => {
    const args = JSON.parse(JSON.stringify(rawArgs).replace("CAN", canary).replace("LOG", canaryLog));
    expect(JSON.stringify(await callRaw(name, args))).not.toContain("CANARY-REPO");
  });

  it("names `configContent` alone when it is missing", async () => {
    const r = await call("validate_config", {});
    expect(r.isError).toBe(true);
    expect(r.content[0]?.text).toBe("Pass `configContent`.");
  });

  it("keeps the scratch file path out of validate_config output", async () => {
    for (const configContent of [{ extends: ["config:recommended"] }, { bogusKey: 1, extends: 5 }]) {
      const blob = JSON.stringify(await call("validate_config", { configContent }));
      expect(blob).not.toContain("renovate-mcp-");
      expect(blob).not.toContain(tmpdir());
      expect(blob).not.toContain(await realpath(tmpdir()));
    }
  });

  it("keeps a temp-dir spelling inside an echoed config value", async () => {
    const key = `docker${tmpdir()}/x`;
    const out = JSON.parse((await call("validate_config", { configContent: { [key]: 1 } })).content[0]!.text) as { output: string };
    expect(out.output).toContain(key);
  });

  it("works on inline content", async () => {
    expect((await call("validate_config", { configContent: { extends: ["config:recommended"] } })).isError).toBeFalsy();
    expect((await call("lint_config", { configContent: {} })).isError).toBeFalsy();
    expect((await call("migrate_config", { configContent: { pinVersions: true } })).isError).toBeFalsy();
    expect((await call("suggest_presets", { query: "group eslint packages" })).isError).toBeFalsy();
    expect((await call("dry_run_diff", { before: { repositories: {} }, after: { repositories: {} } })).isError).toBeFalsy();
    expect((await call("annotate_dry_run", { report: { repositories: {} }, repo: "acme/app" })).isError).toBeFalsy();
    expect(
      (await call("explain_dependency", { report: { repositories: {} }, depName: "x", repo: "acme/app" })).isError,
    ).toBeFalsy();
  });
});
