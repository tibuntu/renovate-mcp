import { describe, it, expect } from "vitest";
import type { HostedPlatform } from "../../src/lib/gitRemote.js";
import {
  cloneBaseUrl,
  createLimiter,
  loadServiceConfig,
  repoAllowed,
} from "../../src/lib/serviceConfig.js";

const base = { RENOVATE_PLATFORM: "github", RENOVATE_MCP_AUTH_TOKEN: "s3cret" };

describe("serviceConfig", () => {
  it("applies the defaults", () => {
    expect(loadServiceConfig(base)).toEqual({
      ok: true,
      config: {
        port: 8080,
        authToken: "s3cret",
        allowedRepos: [],
        maxConcurrentRuns: 2,
        maxConcurrentFetches: 4,
        platform: "github",
        cloneBaseUrl: "https://github.com",
      },
    });
  });

  it.each([
    [{ ...base, RENOVATE_PLATFORM: undefined }, "RENOVATE_PLATFORM"],
    [{ ...base, RENOVATE_PLATFORM: "local" }, "RENOVATE_PLATFORM"],
    [{ RENOVATE_PLATFORM: "github" }, "RENOVATE_MCP_AUTH_TOKEN"],
    [{ RENOVATE_PLATFORM: "github", RENOVATE_MCP_AUTH_TOKEN: "  \n" }, "RENOVATE_MCP_AUTH_TOKEN"],
    [
      { RENOVATE_PLATFORM: "github", RENOVATE_MCP_AUTH_TOKEN: "" },
      "RENOVATE_MCP_ALLOW_UNAUTHENTICATED",
    ],
    [{ ...base, RENOVATE_MCP_ALLOWED_REPOS: "acme/*" }, "RENOVATE_MCP_ALLOWED_REPOS"],
    [{ ...base, RENOVATE_MCP_ALLOWED_REPOS: '["acme/*", 3]' }, "RENOVATE_MCP_ALLOWED_REPOS"],
    [{ ...base, RENOVATE_MCP_ALLOWED_HOSTS: "{}" }, "RENOVATE_MCP_ALLOWED_HOSTS"],
    [{ ...base, RENOVATE_MCP_ALLOWED_ORIGINS: "x" }, "RENOVATE_MCP_ALLOWED_ORIGINS"],
    [{ ...base, RENOVATE_MCP_HOST_TOKENS: "nope" }, "RENOVATE_MCP_HOST_TOKENS"],
    [{ ...base, RENOVATE_MCP_PORT: "70000" }, "RENOVATE_MCP_PORT"],
    [{ ...base, RENOVATE_MCP_MAX_CONCURRENT_RUNS: "0" }, "RENOVATE_MCP_MAX_CONCURRENT_RUNS"],
    [{ ...base, RENOVATE_MCP_MAX_CONCURRENT_FETCHES: "x" }, "RENOVATE_MCP_MAX_CONCURRENT_FETCHES"],
    [{ ...base, RENOVATE_ENDPOINT: "http://gitlab.example.com/api/v4/" }, "RENOVATE_ENDPOINT"],
  ])("refuses %j naming %s", (env, name) => {
    const res = loadServiceConfig(env);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain(name);
      expect(res.error).not.toContain("s3cret");
    }
  });

  it("accepts no token when unauthenticated access is allowed", () => {
    const res = loadServiceConfig({
      RENOVATE_PLATFORM: "gitlab",
      RENOVATE_MCP_ALLOW_UNAUTHENTICATED: "true",
      RENOVATE_MCP_PORT: "0",
    });
    expect(res).toMatchObject({ ok: true, config: { port: 0, platform: "gitlab" } });
    if (res.ok) expect(res.config.authToken).toBeUndefined();
  });

  it.each([
    [["acme/*"], "acme/app", true],
    [["acme/*"], "acme/team/app", false],
    [["platform/**"], "platform/a/b", true],
    [[], "acme/app", false],
    [["**"], "a/b", true],
    [["!acme/secret"], "acme/app", false],
    [["acme/*"], "ACME/App", true],
    [["acme/.github"], "acme/.github", true],
  ])("repoAllowed(%j, %s) is %s", (list, repo, want) =>
    expect(repoAllowed(list, repo)).toBe(want),
  );

  it.each([
    ["github", undefined, "https://github.com"],
    ["gitlab", undefined, "https://gitlab.com"],
    ["bitbucket", undefined, "https://bitbucket.org"],
    ["github", "https://api.github.com/", "https://github.com"],
    ["github", "https://ghe.example.com/api/v3/", "https://ghe.example.com"],
    ["gitlab", "https://gitlab.example.com/api/v4/", "https://gitlab.example.com"],
    ["gitlab", "https://example.com/gitlab/api/v4", "https://example.com/gitlab"],
    ["gitea", "https://user:pw@git.example.com/api/v1/", "https://git.example.com"],
    ["gitlab", "http://gitlab.example.com/api/v4/", null],
    ["gitlab", "not a url", null],
  ])("cloneBaseUrl(%s, %s) is %s", (p, e, want) =>
    expect(cloneBaseUrl(p as HostedPlatform, e)).toBe(want),
  );

  it("limiter hands out max slots and frees them", () => {
    const l = createLimiter(2);
    const a = l.tryAcquire();
    const b = l.tryAcquire();
    expect(a && b).toBeTruthy();
    expect(l.tryAcquire()).toBeNull();
    a!();
    a!();
    expect(l.tryAcquire()).not.toBeNull();
    expect(l.tryAcquire()).toBeNull();
  });
});
