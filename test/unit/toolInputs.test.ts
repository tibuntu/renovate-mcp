import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  assertRepoDir,
  boundaryRelabeler,
  serverPathMap,
  checkConfigFileInput,
  hostTokensError,
  loadConfigFile,
  loadConfigSource,
  repoFields,
  stdioOnly,
  toolInput,
  withConfigSource,
  withRepo,
} from "../../src/lib/toolInputs.js";
import { STDIO_MODE, type ServerMode } from "../../src/lib/serverMode.js";
import { makeFixtureHost, testRuntime } from "../helpers/gitFixture.js";

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(
    path.join(tmpdir(), `rmcp-${path.basename(import.meta.url, ".ts")}-${process.pid}-`),
  );
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

const guardMessage = (value: string) =>
  `repoPath must be an absolute path to an existing directory (got: ${value})`;

describe("assertRepoDir", () => {
  it("rejects a relative path", async () => {
    expect(await assertRepoDir("relative/repo")).toBe(guardMessage("relative/repo"));
  });

  it("rejects a nonexistent path", async () => {
    const missing = path.join(repo, "missing");
    expect(await assertRepoDir(missing)).toBe(guardMessage(missing));
  });

  it("rejects a file", async () => {
    const file = path.join(repo, "file");
    await writeFile(file, "x");
    expect(await assertRepoDir(file)).toBe(guardMessage(file));
  });

  it("returns null for an existing directory", async () => {
    expect(await assertRepoDir(repo)).toBeNull();
  });
});

describe("loadConfigSource", () => {
  it("rejects both inputs", async () => {
    expect(await loadConfigSource({ repoPath: repo, configContent: {} })).toEqual({
      error: "Pass either repoPath or configContent, not both.",
    });
  });

  it("rejects neither input", async () => {
    expect(await loadConfigSource({})).toEqual({
      error: "Provide either repoPath or configContent.",
    });
  });

  it("runs the repoPath guard", async () => {
    expect(await loadConfigSource({ repoPath: "relative/repo" })).toEqual({
      error: guardMessage("relative/repo"),
    });
  });

  it("treats an empty repoPath as given, not absent", async () => {
    expect(await loadConfigSource({ repoPath: "" })).toEqual({ error: guardMessage("") });
  });

  it("reports a repo without config", async () => {
    expect(await loadConfigSource({ repoPath: repo })).toEqual({
      error: `No Renovate configuration found in ${repo}.`,
    });
  });

  it("returns inline content as-is with no path", async () => {
    const configContent = { extends: ["config:recommended"] };
    expect(await loadConfigSource({ configContent })).toEqual({ config: configContent });
  });

  it("locates a repo config and reports its relative path", async () => {
    await writeFile(path.join(repo, "renovate.json"), '{"extends":["config:recommended"]}');
    expect(await loadConfigSource({ repoPath: repo })).toEqual({
      config: { extends: ["config:recommended"] },
      path: "renovate.json",
    });
  });
});

describe("hostTokensError", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns the parse error for a malformed RENOVATE_MCP_HOST_TOKENS when fetching", () => {
    vi.stubEnv("RENOVATE_MCP_HOST_TOKENS", "[{}]");
    expect(hostTokensError(true)).toMatch(/RENOVATE_MCP_HOST_TOKENS\[0\]/);
  });

  it("returns null when nothing is fetched", () => {
    vi.stubEnv("RENOVATE_MCP_HOST_TOKENS", "[{}]");
    expect(hostTokensError(false)).toBeNull();
    expect(hostTokensError(undefined)).toBeNull();
  });

  it("returns null for a valid or unset var", () => {
    vi.stubEnv("RENOVATE_MCP_HOST_TOKENS", "");
    expect(hostTokensError(true)).toBeNull();
    vi.stubEnv(
      "RENOVATE_MCP_HOST_TOKENS",
      JSON.stringify([{ matchHost: "gitlab.example.com", hostType: "gitlab", tokenEnv: "ACME" }]),
    );
    expect(hostTokensError(true)).toBeNull();
  });
});

const ONE_OF = "Pass exactly one of `configPath` or `configContent`.";
const ABSOLUTE = "`configPath` must be an absolute path.";

describe("checkConfigFileInput", () => {
  it("requires exactly one source, by presence rather than truthiness", () => {
    expect(checkConfigFileInput({})).toBe(ONE_OF);
    expect(checkConfigFileInput({ configPath: "/a.json", configContent: {} })).toBe(ONE_OF);
    expect(checkConfigFileInput({ configPath: "", configContent: {} })).toBe(ONE_OF);
  });

  it("requires an absolute configPath", () => {
    expect(checkConfigFileInput({ configPath: "rel/renovate.json" })).toBe(ABSOLUTE);
    expect(checkConfigFileInput({ configPath: "" })).toBe(ABSOLUTE);
    expect(checkConfigFileInput({ configPath: "/abs/renovate.json" })).toBeNull();
    expect(checkConfigFileInput({ configContent: {} })).toBeNull();
  });
});

describe("loadConfigFile", () => {
  it("returns inline content as-is", async () => {
    expect(await loadConfigFile({ configContent: { a: 1 } })).toEqual({
      ok: true,
      config: { a: 1 },
    });
  });

  it("parses a JSON5 file", async () => {
    const file = path.join(repo, "renovate.json5");
    await writeFile(file, "{ extends: ['config:base'], // c\n}");
    expect(await loadConfigFile({ configPath: file })).toEqual({
      ok: true,
      config: { extends: ["config:base"] },
      path: file,
    });
  });

  it("refuses both, neither and an empty configPath with the same text", async () => {
    const both = { ok: false, error: ONE_OF };
    expect(await loadConfigFile({})).toEqual(both);
    expect(await loadConfigFile({ configPath: "", configContent: {} })).toEqual(both);
  });

  it("refuses a relative configPath", async () => {
    expect(await loadConfigFile({ configPath: "renovate.json" })).toEqual({
      ok: false,
      error: ABSOLUTE,
    });
  });

  it("reports unreadable and unparseable files with the path", async () => {
    const missing = path.join(repo, "missing.json");
    const res = await loadConfigFile({ configPath: missing });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain(`Could not read or parse config at ${missing}: `);
    const bad = path.join(repo, "bad.json");
    await writeFile(bad, "{ nope");
    const res2 = await loadConfigFile({ configPath: bad });
    expect(!res2.ok && res2.error).toContain(`Could not read or parse config at ${bad}: `);
  });

  it("refuses a non-object file", async () => {
    const file = path.join(repo, "arr.json");
    await writeFile(file, "[]");
    expect(await loadConfigFile({ configPath: file })).toEqual({
      ok: false,
      error: `Config at ${file} must be a JSON object.`,
    });
  });
});

describe("mode-aware helpers", () => {
  const originalEnv = { ...process.env };
  let host: Awaited<ReturnType<typeof makeFixtureHost>>;
  let svc: ServerMode;
  let testTmp: string;

  const ok = (t: string): CallToolResult => ({ content: [{ type: "text", text: t }] });
  const text = (r: CallToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
  const leftovers = async () => (await readdir(testTmp)).filter((n) => n.startsWith("renovate-mcp-fetch-"));

  beforeAll(async () => {
    host = await makeFixtureHost({
      "acme/app": { "renovate.json": '{ "extends": ["config:recommended"] }' },
      "acme/bare": { "README.md": "no config" },
    });
  });
  afterAll(async () => {
    await host.remove();
  });
  beforeEach(async () => {
    // Own TMPDIR per test so leftover clones are attributable; mutate process.env, never replace it.
    testTmp = await realpath(await mkdtemp(path.join(tmpdir(), "renovate-mcp-inputstest-")));
    process.env.TMPDIR = testTmp;
    for (const k of ["GITHUB_TOKEN", "RENOVATE_TOKEN", "GITHUB_COM_TOKEN", "RENOVATE_MCP_GIT_BIN"]) delete process.env[k];
    svc = { kind: "service", service: testRuntime(host.baseUrl, ["acme/*"]) };
  });
  afterEach(async () => {
    for (const k of Object.keys(process.env)) if (!(k in originalEnv)) delete process.env[k];
    Object.assign(process.env, originalEnv);
    await rm(testTmp, { recursive: true, force: true });
  });

  it("stdio schema keeps repoPath and ignores unknown keys", () => {
    const s = toolInput(STDIO_MODE, { ...repoFields(STDIO_MODE, "d"), ...stdioOnly(STDIO_MODE, { configPath: z.string().optional() }) });
    expect(Object.keys(s.shape).sort()).toEqual(["configPath", "repoPath"]);
    expect(s.safeParse({ repoPath: "/x", extra: 1 }).success).toBe(true);
  });

  it("service schema has repo and ref, no stdio-only field, and is strict", () => {
    const s = toolInput(svc, { ...repoFields(svc, "d"), ...stdioOnly(svc, { configPath: z.string().optional() }) });
    expect(Object.keys(s.shape).sort()).toEqual(["ref", "repo"]);
    expect(s.safeParse({ repo: "acme/app" }).success).toBe(true);
    expect(s.safeParse({ repo: "acme/app", repoPath: "/etc" }).success).toBe(false);
    expect(s.safeParse({}).success).toBe(false);
    expect(toolInput(svc, repoFields(svc, "d", { optional: true })).safeParse({}).success).toBe(true);
  });

  it("withRepo in stdio checks repoPath and runs the body on it", async () => {
    const bad = await withRepo(STDIO_MODE, { repoPath: "relative" }, undefined, async () => ok("unreached"));
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("repoPath must be an absolute path to an existing directory (got: relative)");
    const missing = await withRepo(STDIO_MODE, {}, undefined, async () => ok("unreached"));
    expect(text(missing)).toBe("repoPath must be an absolute path to an existing directory (got: undefined)");
    const good = await withRepo(STDIO_MODE, { repoPath: repo }, undefined, async (dir, label) => ok(`${dir}|${label}`));
    expect(text(good)).toBe(`${repo}|${repo}`);
  });

  it("withRepo in service mode fetches, relabels and removes", async () => {
    let seen = "";
    let seenLabel = "";
    const res = await withRepo(svc, { repo: "acme/app" }, undefined, async (dir, label) => {
      seen = dir;
      seenLabel = label;
      return {
        content: [{ type: "text", text: `read ${dir}/renovate.json and ${JSON.stringify({ p: dir })}` }],
        structuredContent: { nested: [{ path: `${dir}/a` }] },
      };
    });
    expect(seenLabel).toBe("acme/app");
    expect(text(res)).toBe('read acme/app/renovate.json and {"p":"acme/app"}');
    expect(res.structuredContent).toEqual({ nested: [{ path: "acme/app/a" }] });
    expect(JSON.stringify(res)).not.toContain(await realpath(tmpdir()));
    await expect(stat(seen)).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
  });

  it("withRepo relabels an error result and still removes the clone", async () => {
    let seen = "";
    const res = await withRepo(svc, { repo: "acme/app" }, undefined, async (dir) => {
      seen = dir;
      return { isError: true, content: [{ type: "text", text: `bad file ${dir}/x` }] };
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toBe("bad file acme/app/x");
    await expect(stat(seen)).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
  });

  it("withRepo removes the clone when the body throws", async () => {
    let seen = "";
    await expect(
      withRepo(svc, { repo: "acme/app" }, undefined, async (dir) => {
        seen = dir;
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(seen).not.toBe("");
    await expect(stat(seen)).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
  });

  it("withRepo relabels a thrown error's message", async () => {
    let seen = "";
    const rejection = await withRepo(svc, { repo: "acme/app" }, undefined, async (dir) => {
      seen = dir;
      throw new Error(`boom in ${dir}/renovate.json`);
    }).catch((e: Error) => e);
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe("boom in acme/app/renovate.json");
    expect((rejection as Error).stack).not.toContain(testTmp);
    await expect(stat(seen)).rejects.toThrow();
  });

  it("withRepo relabels the clone and its parent under a symlinked TMPDIR", async () => {
    const realTmp = path.join(testTmp, "real");
    const alias = path.join(testTmp, "alias");
    await mkdir(realTmp);
    await symlink(realTmp, alias);
    process.env.TMPDIR = alias;
    let seen = "";
    const res = await withRepo(svc, { repo: "acme/app" }, undefined, async (dir) => {
      seen = dir;
      const parent = path.dirname(dir);
      const unresolved = path.join(alias, path.relative(realTmp, dir));
      return {
        content: [{ type: "text", text: [dir, unresolved, parent, path.dirname(unresolved)].join("\n") }],
        structuredContent: { [unresolved]: { flat: `${path.dirname(unresolved)}/flattened` } },
      };
    });
    expect(seen.startsWith(`${realTmp}/`)).toBe(true);
    const json = JSON.stringify(res);
    expect(json).not.toContain(alias);
    expect(json).not.toContain(realTmp);
    expect(json).not.toContain("renovate-mcp-fetch-");
    expect(text(res)).toBe(["acme/app", "acme/app", "acme/app", "acme/app"].join("\n"));
    expect(res.structuredContent).toEqual({ "acme/app": { flat: "acme/app/flattened" } });
    expect((await readdir(realTmp)).filter((n) => n.startsWith("renovate-mcp-fetch-"))).toEqual([]);
  });

  it("withRepo returns the fetch error as an isError result", async () => {
    let ran = false;
    const res = await withRepo(svc, { repo: "other/app" }, undefined, async () => {
      ran = true;
      return ok("unreached");
    });
    expect(ran).toBe(false);
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("not on this service's allowlist");
  });

  it("withConfigSource takes configContent without fetching", async () => {
    const res = await withConfigSource(svc, { configContent: { extends: [] } }, undefined, async (src) => ok(JSON.stringify(src)));
    expect(text(res)).toBe('{"config":{"extends":[]}}');
    expect(await leftovers()).toEqual([]);
  });

  it("withConfigSource loads the repo's config in service mode", async () => {
    const res = await withConfigSource(svc, { repo: "acme/app" }, undefined, async (src) =>
      ok(JSON.stringify({ config: src.config, path: src.path, label: src.label, dir: src.dir })),
    );
    expect(JSON.parse(text(res))).toEqual({
      config: { extends: ["config:recommended"] },
      path: "renovate.json",
      label: "acme/app",
      dir: "acme/app",
    });
    expect(await leftovers()).toEqual([]);
  });

  it("withConfigSource names repo, not repoPath, in service errors", async () => {
    expect(text(await withConfigSource(svc, {}, undefined, async () => ok("x")))).toBe("Provide either repo or configContent.");
    expect(text(await withConfigSource(svc, { repo: "acme/app", configContent: {} }, undefined, async () => ok("x")))).toBe("Pass either repo or configContent, not both.");
    expect(text(await withConfigSource(svc, { repo: "acme/bare" }, undefined, async () => ok("x")))).toBe("No Renovate configuration found in acme/bare.");
    expect(await leftovers()).toEqual([]);
  });

  it("withConfigSource in stdio keeps today's messages", async () => {
    expect(text(await withConfigSource(STDIO_MODE, {}, undefined, async () => ok("x")))).toBe("Provide either repoPath or configContent.");
    expect(text(await withConfigSource(STDIO_MODE, { repoPath: "rel" }, undefined, async () => ok("x")))).toBe(guardMessage("rel"));
    expect(text(await withConfigSource(STDIO_MODE, { repoPath: repo }, undefined, async () => ok("x")))).toBe(`No Renovate configuration found in ${repo}.`);
    await writeFile(path.join(repo, "renovate.json"), "{}");
    const res = await withConfigSource(STDIO_MODE, { repoPath: repo }, undefined, async (src) => ok(JSON.stringify(src)));
    expect(JSON.parse(text(res))).toEqual({ config: {}, path: "renovate.json", dir: repo, label: repo });
  });
});

describe("boundaryRelabeler / serverPathMap", () => {
  it("replaces whole path prefixes, longest first, in one pass, and leaves /tmpl alone", () => {
    const relabel = boundaryRelabeler([
      ["/tmp", "<tmp>"],
      ["/tmp/clone/repo", "/tmp/clone/repo"],
      ["/", "<root>"],
      ["/usr/bin/renovate", "renovate"],
    ]);
    expect(relabel("/tmp/x /tmp /tmpl/y /tmp/clone/repo/a /usr/bin/renovate ENOENT")).toBe(
      "<tmp>/x <tmp> /tmpl/y /tmp/clone/repo/a renovate ENOENT",
    );
  });
  it("maps the cache and base dirs, $HOME and tmpdir", () => {
    const map = new Map(serverPathMap({ RENOVATE_CACHE_DIR: "/opt/c", RENOVATE_BASE_DIR: "rel" }));
    expect(map.get("/opt/c")).toBe("<renovate-cache>");
    expect(map.has("rel")).toBe(false);
    expect(map.get(tmpdir())).toBe("<tmp>");
  });
  it("drops a trailing slash from an env path", () => {
    const map = new Map(serverPathMap({ RENOVATE_CACHE_DIR: "/opt/c/" }));
    expect(map.get("/opt/c")).toBe("<renovate-cache>");
    expect(boundaryRelabeler([...map])("cache at /opt/c/x")).toBe("cache at <renovate-cache>/x");
  });
  it("leaves a path alone inside a longer path or URL", () => {
    const relabel = boundaryRelabeler([["/tmp", "<tmp>"], ["/home/node", "<home>"]]);
    for (const s of ["docker/tmp/Dockerfile", "https://example.com/tmp/x", "@scope/tmp", "apps/home/node/x", "../tmp/x", "~/tmp", "/tmp.x"]) {
      expect(relabel(s)).toBe(s);
    }
  });
  it("relabels a path at a start, after a delimiter, and before a full stop", () => {
    const relabel = boundaryRelabeler([["/tmp", "<tmp>"]]);
    expect(relabel("/tmp/x")).toBe("<tmp>/x");
    expect(relabel('"/tmp/x"')).toBe('"<tmp>/x"');
    expect(relabel("path=/tmp/x (/tmp) [/tmp],/tmp")).toBe("path=<tmp>/x (<tmp>) [<tmp>],<tmp>");
    expect(relabel("PATH=/usr/bin:/tmp/x and file:///tmp/y")).toBe("PATH=/usr/bin:<tmp>/x and file://<tmp>/y");
    expect(relabel("wrote to /tmp.")).toBe("wrote to <tmp>.");
  });
});
