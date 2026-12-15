import { describe, it, expect, afterEach } from "vitest";
import http from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SERVICE_BODY_MAX_BYTES } from "../../src/serve.js";
import { startServer } from "../helpers/mcpSession.js";
import {
  SERVICE_TEST_ENV,
  makeFakeGit,
  runServe,
  startService,
  type ServiceSession,
} from "../helpers/serviceSession.js";

const initParams = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "vitest", version: "0" },
};

let s: ServiceSession | undefined;
let tmpRoot: string | undefined;

afterEach(async () => {
  await s?.close();
  s = undefined;
  if (tmpRoot) await rm(tmpRoot, { recursive: true, force: true });
  tmpRoot = undefined;
});

/** `fetch` forbids overriding `Host`, so these go through node:http. */
function raw(
  url: string,
  method: string,
  headers: Record<string, string> = {},
  body?: string | Buffer,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    // The server may answer (and close) before a large body is fully sent.
    req.on("error", reject);
    req.end(body);
  });
}

const rawGet = (url: string, headers?: Record<string, string>) => raw(url, "GET", headers);
const rawPost = (url: string, body: string | Buffer, headers: Record<string, string> = {}) =>
  raw(url, "POST", {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...headers,
  }, body);

const toolsList = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const post = (session: ServiceSession, headers: Record<string, string>) =>
  rawPost(session.baseUrl + "/mcp", toolsList, headers);

describe("renovate-mcp serve", () => {
  it("still speaks stdio without an argument", async () => {
    const stdio = await startServer();
    await stdio.close();
  });

  it("rejects an unknown argument", async () => {
    expect(await runServe({}, ["bogus"])).toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Usage: renovate-mcp [serve]"),
    });
  });

  it.each([
    [{ RENOVATE_PLATFORM: "local" }, "RENOVATE_PLATFORM"],
    [{ RENOVATE_MCP_ALLOW_UNAUTHENTICATED: "" }, "RENOVATE_MCP_AUTH_TOKEN"],
    [{ RENOVATE_MCP_ALLOWED_REPOS: "x" }, "RENOVATE_MCP_ALLOWED_REPOS"],
    [{ RENOVATE_MCP_HOST_TOKENS: "x" }, "RENOVATE_MCP_HOST_TOKENS"],
    [{ RENOVATE_MCP_GIT_BIN: "/nonexistent/git" }, "Failed to run `git`"],
    [{ RENOVATE_BIN: "/nonexistent/renovate" }, "Failed to run `renovate`"],
  ])("refuses to start with %j", async (env, needle) => {
    const res = await runServe({ ...SERVICE_TEST_ENV, ...env });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(needle);
    expect(res.stderr).not.toContain("service listening");
    expect(res.stderr.trim().split("\n")).toHaveLength(1);
  });

  it("refuses to start on git older than 2.32", async () => {
    tmpRoot = await mkdtemp(path.join(tmpdir(), "svc-old-git-"));
    const res = await runServe({
      ...SERVICE_TEST_ENV,
      RENOVATE_MCP_GIT_BIN: await makeFakeGit(tmpRoot),
      FAKE_GIT_VERSION: "2.30.0",
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("git 2.32 or newer");
    expect(res.stderr).not.toContain("service listening");
    expect(res.stderr.trim().split("\n")).toHaveLength(1);
  });

  it("answers the health endpoints without auth and with any Host", async () => {
    s = await startService({
      RENOVATE_MCP_AUTH_TOKEN: "tok",
      RENOVATE_MCP_ALLOWED_HOSTS: '["mcp.example.com"]',
    });
    for (const p of ["/healthz", "/readyz"]) {
      const res = await rawGet(s.baseUrl + p, { Host: "10.0.0.5:8080" });
      expect(res.status).toBe(200);
      expect(res.body).toBe("ok\n");
    }
  });

  it("requires the bearer token on /mcp", async () => {
    s = await startService({ RENOVATE_MCP_AUTH_TOKEN: "tok" });
    expect((await post(s, {})).status).toBe(401);
    expect((await post(s, { Authorization: "Bearer nope" })).status).toBe(401);
    expect((await post(s, { Authorization: "Bearer tok" })).status).toBe(200);
  });

  it("refuses a Host or Origin off the list", async () => {
    s = await startService({
      RENOVATE_MCP_ALLOWED_HOSTS: '["mcp.example.com"]',
      RENOVATE_MCP_ALLOWED_ORIGINS: '["https://app.example.com"]',
    });
    expect((await post(s, { Host: "evil.example" })).status).toBe(403);
    expect((await post(s, { Host: "mcp.example.com", Origin: "https://evil.example" })).status).toBe(403);
    expect((await post(s, { Host: "mcp.example.com", Origin: "https://app.example.com" })).status).toBe(200);
    expect((await post(s, { Host: "mcp.example.com" })).status).toBe(200); // no Origin: not a browser
  });

  it("serves initialize and tools/list statelessly", async () => {
    s = await startService();
    const init = await s.request<{ serverInfo: { name: string } }>("initialize", initParams);
    expect(init.result?.serverInfo.name).toBe("renovate-mcp");
    const list = await s.request<{ tools: unknown[] }>("tools/list");
    expect(list.result?.tools.length).toBeGreaterThan(0);
  });

  it("answers other paths and methods without crashing", async () => {
    s = await startService();
    expect((await rawGet(s.baseUrl + "/nope")).status).toBe(404);
    expect((await rawGet(s.baseUrl + "/mcp")).status).toBe(405);
    expect((await rawPost(s.baseUrl + "/mcp", "{not json")).status).toBeGreaterThanOrEqual(400);
    expect((await s.request("tools/list")).result).toBeDefined();
  });

  it("refuses a body over the cap", async () => {
    s = await startService();
    const res = await rawPost(s.baseUrl + "/mcp", Buffer.alloc(SERVICE_BODY_MAX_BYTES + 1, " "));
    expect(res.status).toBe(413);
    expect((await s.request("tools/list")).result).toBeDefined();
  });

  it("exits on SIGTERM and leaves no temp directory", async () => {
    tmpRoot = await mkdtemp(path.join(tmpdir(), "serve-sigterm-"));
    s = await startService({ TMPDIR: tmpRoot });
    const exited = new Promise<void>((resolve) => s!.child.once("exit", () => resolve()));
    s.child.kill("SIGTERM");
    let timer: NodeJS.Timeout | undefined;
    const ok = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), 5_000))),
    ]);
    clearTimeout(timer);
    expect(ok).toBe(true);
    expect(await readdir(tmpRoot)).toEqual([]);
  });
});
