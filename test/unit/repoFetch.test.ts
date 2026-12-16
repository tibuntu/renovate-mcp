import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chmod, lstat, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetchRepo, gitVersionError, probeRepo, refNameError, repoNameError, type FetchResult } from "../../src/lib/repoFetch.js";
import type { ServiceRuntime } from "../../src/lib/serverMode.js";
import { makeFixtureHost, testRuntime } from "../helpers/gitFixture.js";

type Ok = Extract<FetchResult, { ok: true }>;
type Err = Extract<FetchResult, { ok: false }>;
const ok = (r: FetchResult): Ok => {
  if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
  return r;
};
const err = (r: FetchResult): Err => {
  if (r.ok) throw new Error(`expected an error, got ${r.dir}`);
  return r;
};

describe("gitVersionError", () => {
  it.each(["2.32.0", "2.39.3", "2.40.0.windows.1", "3.0.0"])("accepts %s", (v) => expect(gitVersionError(v)).toBeNull());
  it.each(["2.31.8", "2.30.0", "1.99.0", "weird"])("refuses %s", (v) => expect(gitVersionError(v)).toContain("2.32"));
});

describe("repoNameError / refNameError", () => {
  it.each([
    "acme", "acme/", "/acme/app", "acme//app", "acme/../app", "acme/.", "-acme/app", "acme/-app",
    "acme/app name", "acme/app;rm", "https://github.com/acme/app", "git@github.com:acme/app",
  ])("refuses the name %s", (repo) => expect(repoNameError(repo)).toContain("owner/repo"));
  it("refuses a .git suffix with the same hint", () => expect(repoNameError("acme/app.git")).toContain("owner/repo"));
  it("refuses a name over the byte limit", () => expect(repoNameError(`a/${"x".repeat(256)}`)).toContain("owner/repo"));
  it.each(["acme/app", "group/sub/project", "a.b/c_d-e"])("accepts %s", (r) => expect(repoNameError(r)).toBeNull());
  it.each(["-x", "a..b/../c", "a b", "", "x".repeat(257)])("refuses the ref %j", (r) =>
    expect(refNameError(r)).not.toBeNull(),
  );
  it.each(["main", "release/1.x", "v1.2.3"])("accepts the ref %s", (r) => expect(refNameError(r)).toBeNull());
});

describe("fetchRepo", () => {
  const originalEnv = { ...process.env };
  let host: Awaited<ReturnType<typeof makeFixtureHost>>;
  let outside: string;
  let rt: ServiceRuntime;
  let testTmp: string;

  beforeAll(async () => {
    outside = await mkdtemp(path.join(tmpdir(), "renovate-mcp-outside-"));
    await writeFile(path.join(outside, "secret.txt"), "TOP-SECRET");
    host = await makeFixtureHost(
      {
        "acme/app": { "renovate.json": "{}" },
        "acme/linky": { "renovate.json": "{}", leak: { symlink: path.join(outside, "secret.txt") } },
        "acme/empty": {},
      },
      { branches: { "acme/app": ["feature"] } },
    );
  });
  afterAll(async () => {
    await host.remove();
    await rm(outside, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // Own TMPDIR per test: vitest runs files in parallel, so the shared tmpdir
    // cannot tell this file's leftovers from another's.
    testTmp = await realpath(await mkdtemp(path.join(tmpdir(), "renovate-mcp-fetchtest-")));
    // Mutate, never replace, process.env: os.tmpdir() reads the real environment.
    process.env.TMPDIR = testTmp;
    for (const k of ["GITHUB_TOKEN", "RENOVATE_TOKEN", "GITHUB_COM_TOKEN", "RENOVATE_MCP_GIT_BIN"]) delete process.env[k];
    rt = testRuntime(host.baseUrl, ["acme/*"]);
  });
  afterEach(async () => {
    for (const k of Object.keys(process.env)) if (!(k in originalEnv)) delete process.env[k];
    Object.assign(process.env, originalEnv);
    await rm(testTmp, { recursive: true, force: true });
  });

  const leftovers = async () => (await readdir(testTmp)).filter((n) => n.startsWith("renovate-mcp-fetch-"));

  it("refuses a repo off the allowlist without spawning git", async () => {
    process.env.RENOVATE_MCP_GIT_BIN = "/nonexistent/git"; // would surface a spawn error if spawned
    const res = await fetchRepo(testRuntime(host.baseUrl, ["acme/*"]), { repo: "other/app" });
    expect(res).toEqual({ ok: false, error: expect.stringContaining("not on this service's allowlist") });
  });

  it("refuses a bad name or ref without spawning git", async () => {
    process.env.RENOVATE_MCP_GIT_BIN = "/nonexistent/git";
    expect(err(await fetchRepo(rt, { repo: "acme/../x" })).error).toContain("owner/repo");
    expect(err(await fetchRepo(rt, { repo: "acme/app", ref: "--upload-pack=x" })).error).toContain(
      "`ref` must be a branch or tag name",
    );
  });

  it("clones the default branch", async () => {
    const res = ok(await fetchRepo(rt, { repo: "acme/app" }));
    expect(await readFile(path.join(res.dir, "renovate.json"), "utf8")).toBe("{}");
    expect(res.dir).toBe(await realpath(res.dir));
    expect(res.dir.startsWith(testTmp + path.sep)).toBe(true); // the leftover checks below look in the right place
    expect((await stat(path.dirname(res.dir))).mode & 0o777).toBe(0o700);
    await res.remove();
    await expect(stat(res.dir)).rejects.toThrow();
    expect(await leftovers()).toEqual([]);
  });

  it("clones a named ref", async () => {
    const res = ok(await fetchRepo(rt, { repo: "acme/app", ref: "feature" }));
    expect(await readFile(path.join(res.dir, "marker.txt"), "utf8")).toBe("feature");
    await res.remove();
  });

  it("does not materialise symlinks", async () => {
    const res = ok(await fetchRepo(rt, { repo: "acme/linky" }));
    expect((await lstat(path.join(res.dir, "leak"))).isSymbolicLink()).toBe(false);
    expect(await readFile(path.join(res.dir, "leak"), "utf8")).not.toContain("TOP-SECRET");
    await res.remove();
  });

  it("keeps the token out of .git/config", async () => {
    process.env.GITHUB_TOKEN = "ghp_unit_test_token";
    const res = ok(await fetchRepo(rt, { repo: "acme/app" }));
    expect(await readFile(path.join(res.dir, ".git", "config"), "utf8")).not.toContain("ghp_unit_test_token");
    await res.remove();
  });

  it("passes the token as an env-only extraHeader, never in argv, and drops inherited GIT_* vars", async () => {
    const dump = path.join(testTmp, "dump.txt");
    const fake = path.join(testTmp, "fake-git");
    await writeFile(fake, `#!/bin/sh\n{ printf '%s\\n' "$@"; echo ---; env; } > '${dump}'\nexit 128\n`);
    await chmod(fake, 0o755);
    process.env.RENOVATE_MCP_GIT_BIN = fake;
    process.env.GITHUB_TOKEN = "ghp_unit_test_token";
    process.env.GIT_DIR = "/should/not/leak";
    const https = testRuntime("https://github.com", ["acme/*"]);
    const res = err(await fetchRepo(https, { repo: "acme/app" }));
    expect(res.error).not.toContain("ghp_unit_test_token");
    const [argv = "", env = ""] = (await readFile(dump, "utf8")).split("\n---\n");
    expect(argv).not.toContain("ghp_unit_test_token");
    expect(argv.split("\n")).toEqual(expect.arrayContaining(["--", "https://github.com/acme/app.git"]));
    const basic = Buffer.from("x-access-token:ghp_unit_test_token").toString("base64");
    expect(env).toContain(`=Authorization: Basic ${basic}`);
    expect(env).toContain("=http.https://github.com/.extraHeader");
    expect(env).toContain("GIT_ALLOW_PROTOCOL=https\n");
    expect(env).not.toContain("GIT_DIR=");
    expect(await leftovers()).toEqual([]);
  });

  it("passes the operator's CA settings to git and no other inherited GIT_* var", async () => {
    const dump = path.join(testTmp, "dump.txt");
    const fake = path.join(testTmp, "fake-git");
    await writeFile(fake, `#!/bin/sh\n{ printf '%s\\n' "$@"; echo ---; env; } > '${dump}'\nexit 128\n`);
    await chmod(fake, 0o755);
    process.env.RENOVATE_MCP_GIT_BIN = fake;
    process.env.GIT_SSL_CAINFO = "/etc/forge-ca/ca.pem";
    process.env.GIT_SSL_CAPATH = "/etc/forge-ca";
    process.env.GIT_SSL_NO_VERIFY = "1";
    process.env.GIT_SSH_COMMAND = "/should/not/leak";
    process.env.GIT_CONFIG_PARAMETERS = "'http.sslVerify=false'";
    const res = err(await fetchRepo(testRuntime("https://github.com", ["acme/*"]), { repo: "acme/app" }));
    const env = (await readFile(dump, "utf8")).split("\n---\n")[1] ?? "";
    expect(env).toContain("GIT_SSL_CAINFO=/etc/forge-ca/ca.pem\n");
    expect(env).toContain("GIT_SSL_CAPATH=/etc/forge-ca\n");
    expect(env).not.toContain("GIT_SSL_NO_VERIFY=");
    expect(env).not.toContain("GIT_SSH_COMMAND=");
    expect(env).not.toContain("GIT_CONFIG_PARAMETERS=");
    expect(res.error).not.toContain("/etc/forge-ca"); // the generic refusal never names a server path
  });

  it("returns one message for a missing repo, a missing ref and an empty repo", async () => {
    const msgs = (
      await Promise.all([
        fetchRepo(rt, { repo: "acme/missing" }),
        fetchRepo(rt, { repo: "acme/app", ref: "nope" }),
        fetchRepo(rt, { repo: "acme/empty" }),
      ])
    ).map(err);
    expect(msgs[1]!.error).toContain(" at `nope`");
    // The message echoes the caller's own repo and ref; apart from those it must be identical.
    expect(new Set(msgs.map((m) => m.error.replace(/ at `[^`]+`/, "").replace(/`[^`]+`/g, "`x`"))).size).toBe(1);
    expect(await leftovers()).toEqual([]);
  });

  it("gives two concurrent calls on one repo separate directories", async () => {
    const [ra, rb] = await Promise.all([fetchRepo(rt, { repo: "acme/app" }), fetchRepo(rt, { repo: "acme/app" })]);
    const a = ok(ra);
    const b = ok(rb);
    expect(a.dir).not.toBe(b.dir);
    await a.remove();
    expect(await readFile(path.join(b.dir, "renovate.json"), "utf8")).toBe("{}");
    await b.remove();
  });

  it("refuses when all fetch slots are taken, and frees its slot after the clone", async () => {
    const one = testRuntime(host.baseUrl, ["acme/*"], { maxConcurrentFetches: 1 });
    const hold = one.fetches.tryAcquire()!;
    expect(err(await fetchRepo(one, { repo: "acme/app" })).error).toBe(
      "Service is busy: 1 repository fetches are already in flight. Retry shortly.",
    );
    hold();
    const res = ok(await fetchRepo(one, { repo: "acme/app" }));
    expect(one.fetches.tryAcquire()).not.toBeNull(); // released before remove()
    await res.remove();
  });

  it("enforces the copy caps", async () => {
    const res = err(await fetchRepo(rt, { repo: "acme/app" }, { limits: { maxFiles: 1 } }));
    expect(res.error).toContain("larger than this service accepts");
    expect(await leftovers()).toEqual([]);
  });

  it("reports a missing git through formatMissingBinaryError", async () => {
    process.env.RENOVATE_MCP_GIT_BIN = "/nonexistent/git";
    const res = err(await fetchRepo(rt, { repo: "acme/app" }));
    expect(res.error).toContain("Failed to run `git`");
    expect(await leftovers()).toEqual([]);
  });

  describe("probeRepo", () => {
    it("answers readable for a repo the clone would get, and leaves nothing behind", async () => {
      expect(await probeRepo(rt, "acme/app")).toEqual({ readable: true });
      expect(await readdir(testTmp)).toEqual([]);
    });

    it("answers with the fetch error for a missing repo", async () => {
      const repo = "acme/missing";
      expect(await probeRepo(rt, repo)).toEqual({ readable: false, error: err(await fetchRepo(rt, { repo })).error });
    });

    it("answers readable and empty for a repo without a commit", async () => {
      expect(await probeRepo(rt, "acme/empty")).toEqual({ readable: true, empty: true });
    });

    it("does not answer, and spawns no git, for a bad name or a repo off the allowlist", async () => {
      process.env.RENOVATE_MCP_GIT_BIN = "/nonexistent/git";
      expect(await probeRepo(rt, "acme/../x")).toEqual({ error: expect.stringContaining("owner/repo") });
      expect(await probeRepo(rt, "other/app")).toEqual({ error: expect.stringContaining("not on this service's allowlist") });
    });

    it("does not answer when all fetch slots are taken, and frees its own slot", async () => {
      const one = testRuntime(host.baseUrl, ["acme/*"], { maxConcurrentFetches: 1 });
      const hold = one.fetches.tryAcquire()!;
      expect(await probeRepo(one, "acme/app")).toEqual({
        error: "Service is busy: 1 repository fetches are already in flight. Retry shortly.",
      });
      hold();
      expect(await probeRepo(one, "acme/app")).toEqual({ readable: true });
      expect(one.fetches.tryAcquire()).not.toBeNull();
    });

    it("does not answer when git is missing", async () => {
      process.env.RENOVATE_MCP_GIT_BIN = "/nonexistent/git";
      expect(await probeRepo(rt, "acme/app")).toEqual({ error: expect.stringContaining("Failed to run `git`") });
    });
  });
});
