import { describe, it, expect } from "vitest";
import type { HostedPlatform } from "../../src/lib/gitRemote.js";
import {
  cloneBaseUrl,
  createLimiter,
  loadServiceConfig,
  redirectUriAllowed,
  repoAllowed,
  userAllowed,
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
        maxReportBytes: 64_000,
        platform: "github",
        cloneBaseUrl: "https://github.com",
        apiBaseUrl: "https://api.github.com",
      },
    });
  });

  describe("write access", () => {
    const write = { ...base, RENOVATE_MCP_WRITE_TOKEN: "wr1te" };
    const config = (env: Record<string, string | undefined>) => {
      const res = loadServiceConfig(env);
      if (!res.ok) throw new Error(res.error);
      return res.config;
    };

    it("is absent without the write token, whatever else is set", () => {
      expect(config({ ...base, RENOVATE_MCP_GIT_AUTHOR: "not an ident", GITHUB_TOKEN: "r" }).write).toBeUndefined();
      expect(config({ ...base, RENOVATE_MCP_WRITE_TOKEN: "  " }).write).toBeUndefined();
    });

    it("carries the token and a default author", () => {
      expect(config({ ...write, GITHUB_TOKEN: "read" }).write).toEqual({
        token: "wr1te",
        author: { name: "renovate-mcp", email: "renovate-mcp@noreply.invalid" },
      });
    });

    it("parses RENOVATE_MCP_GIT_AUTHOR", () => {
      expect(config({ ...write, RENOVATE_MCP_GIT_AUTHOR: " Renovate Config Bot <bot@acme.example> " }).write?.author).toEqual({
        name: "Renovate Config Bot",
        email: "bot@acme.example",
      });
    });

    it.each(["bot@acme.example", "Bot <not-an-email>", "Bot <a@b> trailing", "<a@b>", "B<o>t <a@b>", ". <a@b.c>"])(
      "refuses the author %j",
      (author) => {
        const res = loadServiceConfig({ ...write, RENOVATE_MCP_GIT_AUTHOR: author });
        expect(res).toEqual({ ok: false, error: "RENOVATE_MCP_GIT_AUTHOR must look like `Name <email@example.com>`." });
      },
    );

    it.each([
      "RENOVATE_MCP_AUTH_TOKEN",
      "RENOVATE_TOKEN",
      "GITHUB_TOKEN",
      "GITLAB_TOKEN",
      "GITEA_TOKEN",
      "FORGEJO_TOKEN",
      "BITBUCKET_TOKEN",
      "GITHUB_COM_TOKEN",
      "RENOVATE_GITHUB_COM_TOKEN",
      "GH_TOKEN",
    ])("refuses a write token that is also %s, without echoing it", (name) => {
      const res = loadServiceConfig({ ...base, [name]: "sh4red", RENOVATE_MCP_WRITE_TOKEN: " sh4red " });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain(`The value of RENOVATE_MCP_WRITE_TOKEN is also set in ${name}`);
        expect(res.error).not.toContain("sh4red");
      }
    });

    it("refuses a write token that a host-token entry also holds", () => {
      const res = loadServiceConfig({
        ...write,
        ACME_TOKEN: "wr1te",
        RENOVATE_MCP_HOST_TOKENS: '[{"matchHost":"git.acme.example","hostType":"gitlab","tokenEnv":"ACME_TOKEN"}]',
      });
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining("also set in ACME_TOKEN") });
    });

    it("refuses a write token embedded in another variable, such as inline host rules", () => {
      const token = "glpat-0123456789abcdefghij";
      const res = loadServiceConfig({
        ...base,
        RENOVATE_MCP_WRITE_TOKEN: token,
        RENOVATE_HOST_RULES: JSON.stringify([{ matchHost: "gitlab.com", token }]),
      });
      expect(res).toMatchObject({ ok: false, error: expect.stringContaining("also set in RENOVATE_HOST_RULES") });
      // A short value only counts when it is the whole value.
      expect(loadServiceConfig({ ...base, RENOVATE_MCP_WRITE_TOKEN: "ab", PATH: "/usr/lab/bin" }).ok).toBe(true);
    });

    it("refuses a host-token entry that names the write token, set or not", () => {
      const entry = '[{"matchHost":"github.com","hostType":"github","tokenEnv":"RENOVATE_MCP_WRITE_TOKEN"}]';
      for (const env of [write, base]) {
        const res = loadServiceConfig({ ...env, RENOVATE_MCP_HOST_TOKENS: entry });
        expect(res).toMatchObject({ ok: false, error: expect.stringContaining("must not name RENOVATE_MCP_WRITE_TOKEN") });
      }
    });
  });

  it.each([
    ["github", undefined, "https://api.github.com"],
    ["github", "https://ghe.example.com/api/v3/", "https://ghe.example.com/api/v3"],
    ["gitlab", undefined, "https://gitlab.com/api/v4"],
    ["gitlab", "https://gitlab.example.com/api/v4", "https://gitlab.example.com/api/v4"],
    ["forgejo", undefined, "https://code.forgejo.org/api/v1"],
    // Renovate accepts the bare host for Gitea and Forgejo and appends the API path itself.
    ["forgejo", "https://forge.example.com/", "https://forge.example.com/api/v1"],
    ["gitea", "https://git.example.com/gitea/api/v1/", "https://git.example.com/gitea/api/v1"],
    // Credentials, a query and a fragment never reach a request or an error message.
    ["gitlab", "https://user:pw@gitlab.example.com/api/v4/?x=1#y", "https://gitlab.example.com/api/v4"],
    ["bitbucket", undefined, "https://api.bitbucket.org"],
  ])("apiBaseUrl for %s at %s is %s", (platform, endpoint, want) => {
    const res = loadServiceConfig({ ...base, RENOVATE_PLATFORM: platform, RENOVATE_ENDPOINT: endpoint });
    expect(res).toMatchObject({ ok: true, config: { apiBaseUrl: want } });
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
    [{ ...base, RENOVATE_MCP_MAX_REPORT_BYTES: "1000" }, "RENOVATE_MCP_MAX_REPORT_BYTES"],
    [{ ...base, RENOVATE_MCP_MAX_REPORT_BYTES: "20000000" }, "RENOVATE_MCP_MAX_REPORT_BYTES"],
    [{ ...base, RENOVATE_ENDPOINT: "http://gitlab.example.com/api/v4/" }, "RENOVATE_ENDPOINT"],
  ])("refuses %j naming %s", (env, name) => {
    const res = loadServiceConfig(env);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain(name);
      expect(res.error).not.toContain("s3cret");
    }
  });

  it("takes a report budget override", () => {
    const set = loadServiceConfig({
      RENOVATE_PLATFORM: "gitlab",
      RENOVATE_MCP_ALLOW_UNAUTHENTICATED: "true",
      RENOVATE_MCP_MAX_REPORT_BYTES: "250000",
    });
    expect(set).toMatchObject({ ok: true, config: { maxReportBytes: 250_000 } });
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

  describe("oauth", () => {
    const KEY = "k".repeat(32);
    const oidc = {
      RENOVATE_PLATFORM: "gitlab",
      RENOVATE_MCP_OAUTH_PROVIDER: "oidc",
      RENOVATE_MCP_PUBLIC_URL: "https://mcp.example.com/",
      RENOVATE_MCP_OAUTH_ISSUER: "https://idp.example.com/realms/eng",
      RENOVATE_MCP_OAUTH_CLIENT_ID: "renovate-mcp",
      RENOVATE_MCP_OAUTH_CLIENT_SECRET: "s3cret-client",
      RENOVATE_MCP_OAUTH_SIGNING_KEY: KEY,
      RENOVATE_MCP_OAUTH_ALLOWED_USERS: '["*@acme.example"]',
      RENOVATE_MCP_OAUTH_REDIRECT_URIS: '["https://claude.ai/api/mcp/auth_callback"]',
    };

    it("is absent without a provider, and stands in for the bearer token with one", () => {
      const plain = loadServiceConfig(base);
      expect(plain.ok && plain.config.oauth).toBeUndefined();
      const res = loadServiceConfig(oidc);
      expect(res).toEqual({
        ok: true,
        config: expect.objectContaining({
          oauth: {
            publicUrl: "https://mcp.example.com",
            provider: { kind: "oidc", issuer: "https://idp.example.com/realms/eng" },
            clientId: "renovate-mcp",
            clientSecret: "s3cret-client",
            signingKey: KEY,
            allowedUsers: ["*@acme.example"],
            redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
          },
        }),
      });
      if (res.ok) expect(res.config.authToken).toBeUndefined();
    });

    it("derives the GitHub endpoints from the home platform", () => {
      const res = loadServiceConfig({
        ...oidc,
        RENOVATE_PLATFORM: "github",
        RENOVATE_ENDPOINT: "https://ghe.example.com/api/v3/",
        RENOVATE_MCP_OAUTH_PROVIDER: "github",
        RENOVATE_MCP_OAUTH_ISSUER: undefined,
      });
      expect(res).toMatchObject({
        ok: true,
        config: {
          oauth: {
            provider: {
              kind: "github",
              authorizeUrl: "https://ghe.example.com/login/oauth/authorize",
              tokenUrl: "https://ghe.example.com/login/oauth/access_token",
              userUrl: "https://ghe.example.com/api/v3/user",
            },
          },
        },
      });
    });

    it.each([
      [{ RENOVATE_MCP_OAUTH_PROVIDER: "saml" }, "RENOVATE_MCP_OAUTH_PROVIDER"],
      [{ RENOVATE_MCP_ALLOW_UNAUTHENTICATED: "true" }, "RENOVATE_MCP_ALLOW_UNAUTHENTICATED"],
      [{ RENOVATE_MCP_OAUTH_PROVIDER: "github" }, "RENOVATE_PLATFORM=github"],
      [{ RENOVATE_MCP_PUBLIC_URL: undefined }, "RENOVATE_MCP_PUBLIC_URL"],
      [{ RENOVATE_MCP_PUBLIC_URL: "http://mcp.example.com" }, "RENOVATE_MCP_PUBLIC_URL"],
      [{ RENOVATE_MCP_PUBLIC_URL: "https://mcp.example.com/renovate" }, "RENOVATE_MCP_PUBLIC_URL"],
      [{ RENOVATE_MCP_OAUTH_ISSUER: undefined }, "RENOVATE_MCP_OAUTH_ISSUER"],
      [{ RENOVATE_MCP_OAUTH_ISSUER: "http://idp.example.com" }, "RENOVATE_MCP_OAUTH_ISSUER"],
      [{ RENOVATE_MCP_OAUTH_CLIENT_ID: " " }, "RENOVATE_MCP_OAUTH_CLIENT_ID"],
      [{ RENOVATE_MCP_OAUTH_CLIENT_SECRET: undefined }, "RENOVATE_MCP_OAUTH_CLIENT_SECRET"],
      [{ RENOVATE_MCP_OAUTH_SIGNING_KEY: "short" }, "RENOVATE_MCP_OAUTH_SIGNING_KEY"],
      [{ RENOVATE_MCP_OAUTH_CLIENT_SECRET: KEY }, "RENOVATE_MCP_OAUTH_SIGNING_KEY"],
      [{ RENOVATE_MCP_AUTH_TOKEN: KEY }, "RENOVATE_MCP_OAUTH_SIGNING_KEY"],
      [{ RENOVATE_MCP_OAUTH_ALLOWED_USERS: undefined }, "RENOVATE_MCP_OAUTH_ALLOWED_USERS"],
      [{ RENOVATE_MCP_OAUTH_ALLOWED_USERS: "[]" }, "RENOVATE_MCP_OAUTH_ALLOWED_USERS"],
      [{ RENOVATE_MCP_OAUTH_REDIRECT_URIS: "[]" }, "RENOVATE_MCP_OAUTH_REDIRECT_URIS"],
      [{ RENOVATE_MCP_OAUTH_REDIRECT_URIS: '["http://claude.ai/cb"]' }, "RENOVATE_MCP_OAUTH_REDIRECT_URIS"],
      [{ RENOVATE_MCP_OAUTH_REDIRECT_URIS: '["https://claude.ai/cb#x"]' }, "RENOVATE_MCP_OAUTH_REDIRECT_URIS"],
    ])("refuses %j naming %s", (patch, name) => {
      const res = loadServiceConfig({ ...oidc, ...patch });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain(name);
        for (const secret of ["s3cret-client", KEY]) expect(res.error).not.toContain(secret);
      }
    });

    it.each([
      [["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback", true],
      [["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai/api/mcp/auth_callback/", false],
      [["https://claude.ai/api/mcp/auth_callback"], "https://claude.ai:8443/api/mcp/auth_callback", false],
      [["https://claude.ai/api/mcp/auth_callback"], "https://evil.example/api/mcp/auth_callback", false],
      [["http://127.0.0.1/callback"], "http://127.0.0.1:53682/callback", true],
      [["http://localhost/callback"], "http://localhost:3000/callback", true],
      [["http://localhost/callback"], "http://localhost:3000/other", false],
      [["http://localhost/callback"], "http://localhost.evil.example:3000/callback", false],
      [["https://claude.ai/cb"], "https://claude.ai/cb#frag", false],
      [["https://claude.ai/cb"], "javascript:alert(1)", false],
    ])("redirectUriAllowed(%j, %s) is %s", (list, uri, want) => expect(redirectUriAllowed(list, uri)).toBe(want));

    it.each([
      [["*@acme.example"], ["sub-1", "dev@acme.example"], true],
      [["*@acme.example"], ["sub-1", "dev@evil.example"], false],
      [["octocat"], ["OctoCat"], true],
      [["**"], ["anyone"], true],
      [["sub-1"], ["sub-1"], true],
    ])("userAllowed(%j, %j) is %s", (list, names, want) => expect(userAllowed(list, names)).toBe(want));
  });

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
