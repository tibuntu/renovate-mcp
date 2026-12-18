import { describe, it, expect, vi, afterEach } from "vitest";
import { createSealer, s256 } from "../../src/lib/oauthSeal.js";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  CODE_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  createOAuthServer,
} from "../../src/lib/oauthServer.js";
import { createUpstream, oidcIdentity, type Upstream } from "../../src/lib/oauthUpstream.js";
import type { OAuthConfig } from "../../src/lib/serviceConfig.js";

const KEY = "k".repeat(40);
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const config: OAuthConfig = {
  publicUrl: "https://mcp.example.com",
  provider: { kind: "oidc", issuer: "https://idp.example.com" },
  clientId: "renovate-mcp",
  clientSecret: "client-s3cret",
  signingKey: KEY,
  allowedUsers: ["*@acme.example"],
  redirectUris: [CALLBACK, "http://127.0.0.1/callback"],
};
const VERIFIER = "v".repeat(43);
const CHALLENGE = s256(VERIFIER);

afterEach(() => vi.restoreAllMocks());

function setup(opts: { names?: string[]; cfg?: Partial<OAuthConfig> } = {}) {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const seen: { authorize?: Parameters<Upstream["authorizeUrl"]>[0]; exchange?: Parameters<Upstream["exchange"]>[0] } = {};
  const upstream: Upstream = {
    async authorizeUrl(p) {
      seen.authorize = p;
      return { ok: true, value: `https://idp.example.com/authorize?state=${encodeURIComponent(p.state)}` };
    },
    async exchange(p) {
      seen.exchange = p;
      return p.code === "good" ? { ok: true, value: { sub: "sub-1", names: opts.names ?? ["sub-1", "dev@acme.example"] } } : { ok: false, error: "bad code" };
    },
  };
  const cfg = { ...config, ...opts.cfg };
  const server = createOAuthServer(cfg, { now, upstream });
  const call = (method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}) =>
    server.handle(new Request(new URL(path, "http://localhost"), { method, body: init.body, headers: init.headers }), new URL(path, "http://localhost").pathname);
  const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    call("POST", path, { body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });

  async function register(redirectUris: string[] = [CALLBACK]) {
    const res = await call("POST", "/oauth/register", {
      body: JSON.stringify({ redirect_uris: redirectUris, client_name: "Claude", token_endpoint_auth_method: "none" }),
      headers: { "content-type": "application/json" },
    });
    return { res, body: (await res.json()) as Record<string, unknown> };
  }

  /** register → authorize → upstream → callback; returns the redirect back to the client. */
  async function signIn(over: { code?: string; cookie?: string | null; redirectUri?: string } = {}) {
    const { body } = await register([over.redirectUri ?? CALLBACK]);
    const clientId = body.client_id as string;
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: over.redirectUri ?? CALLBACK,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      state: "client-state",
      resource: "https://mcp.example.com/mcp",
    });
    const auth = await call("GET", `/oauth/authorize?${q}`);
    expect(auth.status).toBe(302);
    const setCookie = auth.headers.get("set-cookie")!;
    const [pair] = setCookie.split(";");
    const state = seen.authorize!.state;
    const cookie = over.cookie === undefined ? pair! : over.cookie;
    const back = await call("GET", `/oauth/callback?${new URLSearchParams({ code: over.code ?? "good", state })}`, {
      headers: cookie === null ? {} : { cookie },
    });
    return { clientId, auth, setCookie, back, location: back.headers.get("location") ? new URL(back.headers.get("location")!) : undefined };
  }

  return { server, call, form, register, signIn, seen, advance: (ms: number) => (clock += ms) };
}

describe("oauthSeal", () => {
  it("opens what it sealed, for the same purpose and key only", () => {
    const a = createSealer(KEY);
    const blob = a.seal("access", { s: "x" }, 60);
    expect(a.open("access", blob)).toMatchObject({ s: "x" });
    expect(a.open("refresh", blob)).toBeUndefined();
    expect(createSealer("z".repeat(40)).open("access", blob)).toBeUndefined();
    const flipped = blob.slice(0, 20) + (blob[20] === "A" ? "B" : "A") + blob.slice(21);
    expect(a.open("access", flipped)).toBeUndefined();
    expect(a.open("access", "not base64!")).toBeUndefined();
    expect(a.open("access", "")).toBeUndefined();
  });

  it("expires", () => {
    let t = 1_000_000;
    const a = createSealer(KEY, () => t);
    const blob = a.seal("code", { j: "1" }, 60);
    t += 59_000;
    expect(a.open("code", blob)).toBeDefined();
    t += 1_000;
    expect(a.open("code", blob)).toBeUndefined();
  });
});

describe("oidcIdentity", () => {
  const jwt = (claims: Record<string, unknown>) =>
    `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
  const expect_ = { issuer: "https://idp.example.com", clientId: "renovate-mcp", nonce: "n1" };
  const good = { iss: expect_.issuer, aud: "renovate-mcp", exp: 2000, nonce: "n1", sub: "s1", email: "a@acme.example", email_verified: true };

  it("takes sub and a verified email", () => {
    expect(oidcIdentity(jwt(good), expect_, 1000)).toEqual({ ok: true, value: { sub: "s1", names: ["s1", "a@acme.example"] } });
    expect(oidcIdentity(jwt({ ...good, email_verified: "true" }), expect_, 1000)).toMatchObject({ value: { names: ["s1", "a@acme.example"] } });
  });

  it("drops an unverified email", () => {
    expect(oidcIdentity(jwt({ ...good, email_verified: false }), expect_, 1000)).toMatchObject({ value: { names: ["s1"] } });
    expect(oidcIdentity(jwt({ ...good, email_verified: undefined }), expect_, 1000)).toMatchObject({ value: { names: ["s1"] } });
  });

  it.each([
    [{ iss: "https://other.example.com" }, "issuer"],
    [{ aud: "other" }, "another client"],
    [{ aud: ["renovate-mcp", "x"], azp: "x" }, "another client"],
    [{ exp: 900 }, "expired"],
    [{ nonce: "n2" }, "nonce"],
    [{ sub: "" }, "subject"],
  ])("refuses %j", (patch, needle) => {
    const res = oidcIdentity(jwt({ ...good, ...patch }), expect_, 1000);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain(needle);
  });

  it("refuses a missing or garbled token", () => {
    expect(oidcIdentity(undefined, expect_, 1000).ok).toBe(false);
    expect(oidcIdentity("a.b", expect_, 1000).ok).toBe(false);
  });
});

describe("createUpstream", () => {
  const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("oidc: discovers once, signs in with Basic and reads the ID token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/.well-known/openid-configuration")) {
        return jsonRes({ issuer: "https://idp.example.com", authorization_endpoint: "https://idp.example.com/auth", token_endpoint: "https://idp.example.com/token" });
      }
      const claims = { iss: "https://idp.example.com", aud: "renovate-mcp", exp: 4_000_000_000, nonce: "n1", sub: "s1" };
      return jsonRes({ access_token: "upstream", id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` });
    }) as unknown as typeof fetch;
    const up = createUpstream(config, fetchImpl);
    const url = await up.authorizeUrl({ redirectUri: "https://mcp.example.com/oauth/callback", state: "st", nonce: "n1", codeChallenge: "cc" });
    expect(url.ok && new URL(url.value).searchParams.get("scope")).toBe("openid email profile");
    const id = await up.exchange({ code: "c", redirectUri: "https://mcp.example.com/oauth/callback", codeVerifier: "v", nonce: "n1" });
    expect(id).toEqual({ ok: true, value: { sub: "s1", names: ["s1"] } });
    expect(calls.filter((c) => c.url.includes("openid-configuration"))).toHaveLength(1);
    const token = calls.find((c) => c.url.endsWith("/token"))!;
    expect((token.init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("renovate-mcp:client-s3cret").toString("base64")}`);
    expect(String(token.init.body)).not.toContain("client-s3cret");
    expect(token.init.redirect).toBe("manual");
  });

  it("oidc: refuses a discovery document for another issuer, and retries later", async () => {
    let issuer = "https://evil.example.com";
    const fetchImpl = (async () =>
      jsonRes({ issuer, authorization_endpoint: "https://idp.example.com/auth", token_endpoint: "https://idp.example.com/token" })) as unknown as typeof fetch;
    const up = createUpstream(config, fetchImpl);
    const p = { redirectUri: "https://mcp.example.com/oauth/callback", state: "s", nonce: "n", codeChallenge: "c" };
    expect(await up.authorizeUrl(p)).toMatchObject({ ok: false, error: expect.stringContaining("another issuer") });
    issuer = "https://idp.example.com";
    expect((await up.authorizeUrl(p)).ok).toBe(true);
  });

  it("github: exchanges the code, reads the login and drops the token", async () => {
    const gh: OAuthConfig = {
      ...config,
      provider: {
        kind: "github",
        authorizeUrl: "https://github.com/login/oauth/authorize",
        tokenUrl: "https://github.com/login/oauth/access_token",
        userUrl: "https://api.github.com/user",
      },
    };
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return url.endsWith("/user") ? jsonRes({ login: "octocat", id: 583231 }) : jsonRes({ access_token: "gho_x", token_type: "bearer" });
    }) as unknown as typeof fetch;
    const up = createUpstream(gh, fetchImpl);
    const url = await up.authorizeUrl({ redirectUri: "https://mcp.example.com/oauth/callback", state: "st", nonce: "n", codeChallenge: "cc" });
    expect(url.ok && url.value).toMatch(/^https:\/\/github\.com\/login\/oauth\/authorize\?client_id=renovate-mcp&/);
    expect(await up.exchange({ code: "c", redirectUri: "x", codeVerifier: "v", nonce: "n" })).toEqual({ ok: true, value: { sub: "583231", names: ["octocat"] } });
    expect((calls[1]!.init.headers as Record<string, string>).Authorization).toBe("Bearer gho_x");
  });

  it("github: a refused code is an error, not an identity", async () => {
    const gh: OAuthConfig = { ...config, provider: { kind: "github", authorizeUrl: "https://github.com/a", tokenUrl: "https://github.com/t", userUrl: "https://api.github.com/user" } };
    const up = createUpstream(gh, (async () => jsonRes({ error: "bad_verification_code" })) as unknown as typeof fetch);
    expect(await up.exchange({ code: "c", redirectUri: "x", codeVerifier: "v", nonce: "n" })).toEqual({
      ok: false,
      error: "GitHub returned no access token (bad_verification_code).",
    });
  });

  it("does not follow a redirect", async () => {
    const up = createUpstream(config, (async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } })) as unknown as typeof fetch);
    const res = await up.authorizeUrl({ redirectUri: "x", state: "s", nonce: "n", codeChallenge: "c" });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("redirect") });
  });
});

describe("oauthServer", () => {
  it("publishes the metadata", async () => {
    const { call } = setup();
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      expect(await (await call("GET", p)).json()).toEqual({
        resource: "https://mcp.example.com/mcp",
        authorization_servers: ["https://mcp.example.com"],
        bearer_methods_supported: ["header"],
        resource_name: "renovate-mcp",
      });
    }
    expect(await (await call("GET", "/.well-known/oauth-authorization-server")).json()).toMatchObject({
      issuer: "https://mcp.example.com",
      authorization_endpoint: "https://mcp.example.com/oauth/authorize",
      token_endpoint: "https://mcp.example.com/oauth/token",
      registration_endpoint: "https://mcp.example.com/oauth/register",
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
    expect((await call("POST", "/.well-known/oauth-authorization-server")).status).toBe(405);
    expect((await call("GET", "/oauth/token")).status).toBe(405);
  });

  it("registers only callbacks on the operator's list", async () => {
    const { register, call } = setup();
    const ok = await register([CALLBACK, "http://127.0.0.1:41234/callback"]);
    expect(ok.res.status).toBe(201);
    expect(ok.body).toMatchObject({ token_endpoint_auth_method: "none", client_name: "Claude", redirect_uris: [CALLBACK, "http://127.0.0.1:41234/callback"] });
    const bad = await register(["https://evil.example/cb"]);
    expect(bad.res.status).toBe(400);
    expect(bad.body.error).toBe("invalid_redirect_uri");
    expect((await register(Array(6).fill(CALLBACK))).body.error).toBe("invalid_redirect_uri");
    const notJson = await call("POST", "/oauth/register", { body: "x", headers: { "content-type": "application/json" } });
    expect(notJson.status).toBe(400);
    const grants = await call("POST", "/oauth/register", {
      body: JSON.stringify({ redirect_uris: [CALLBACK], grant_types: ["client_credentials"] }),
      headers: { "content-type": "application/json" },
    });
    expect(((await grants.json()) as { error: string }).error).toBe("invalid_client_metadata");
  });

  it("runs the whole flow, then accepts the access token", async () => {
    const { signIn, form, server, seen } = setup();
    const { clientId, setCookie, back, location } = await signIn();
    expect(setCookie).toMatch(/^__Host-renovate-mcp-[\w-]+=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
    expect(seen.authorize!.redirectUri).toBe("https://mcp.example.com/oauth/callback");
    expect(seen.exchange!.nonce).toBe(seen.authorize!.nonce);
    expect(s256(seen.exchange!.codeVerifier)).toBe(seen.authorize!.codeChallenge);
    expect(back.status).toBe(302);
    expect(back.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(location!.origin + location!.pathname).toBe(CALLBACK);
    expect(location!.searchParams.get("state")).toBe("client-state");
    expect(location!.searchParams.get("iss")).toBe("https://mcp.example.com");
    const code = location!.searchParams.get("code")!;

    const res = await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: VERIFIER });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const tok = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number; token_type: string };
    expect(tok).toMatchObject({ token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_SECONDS });
    expect(server.verify(`Bearer ${tok.access_token}`)).toEqual({ sub: "sub-1", names: ["sub-1", "dev@acme.example"] });
    expect(server.verify(`Bearer ${tok.refresh_token}`)).toBeUndefined();
    expect(server.verify(`Bearer ${clientId}`)).toBeUndefined();
    expect(server.verify(null)).toBeUndefined();

    // Single use.
    const again = await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: VERIFIER });
    expect(((await again.json()) as { error_description: string }).error_description).toContain("already used");

    const refreshed = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: clientId });
    expect(refreshed.status).toBe(200);
    const tok2 = (await refreshed.json()) as { access_token: string };
    expect(server.verify(`bearer ${tok2.access_token}`)).toMatchObject({ sub: "sub-1" });
  });

  it("refuses a code for another client, redirect URI or verifier, and an expired one", async () => {
    const { signIn, form, register, advance } = setup();
    const { clientId, location } = await signIn();
    const code = location!.searchParams.get("code")!;
    const other = (await register()).body.client_id as string;
    const base = { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: VERIFIER };
    const err = async (fields: Record<string, string>) => ((await (await form("/oauth/token", fields)).json()) as { error: string }).error;
    expect(await err({ ...base, client_id: other })).toBe("invalid_grant");
    expect(await err({ ...base, client_id: "made-up" })).toBe("invalid_client");
    expect(await err({ ...base, redirect_uri: "https://claude.ai/other" })).toBe("invalid_grant");
    expect(await err({ ...base, code_verifier: "w".repeat(43) })).toBe("invalid_grant");
    expect(await err({ ...base, grant_type: "password" })).toBe("unsupported_grant_type");
    advance(CODE_TTL_SECONDS * 1000);
    expect(await err(base)).toBe("invalid_grant");
  });

  it("needs redirect_uri at the token endpoint exactly when authorize had it", async () => {
    const { register, call, form, seen } = setup();
    const clientId = (await register()).body.client_id as string;
    const codeFor = async (withUri: boolean) => {
      const q = new URLSearchParams({ response_type: "code", client_id: clientId, code_challenge: CHALLENGE, code_challenge_method: "S256" });
      if (withUri) q.set("redirect_uri", CALLBACK);
      const auth = await call("GET", `/oauth/authorize?${q}`);
      const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
      const back = await call("GET", `/oauth/callback?${new URLSearchParams({ code: "good", state: seen.authorize!.state })}`, { headers: { cookie } });
      return new URL(back.headers.get("location")!).searchParams.get("code")!;
    };
    const exchange = (code: string, uri?: string) =>
      form("/oauth/token", { grant_type: "authorization_code", code, client_id: clientId, code_verifier: VERIFIER, ...(uri ? { redirect_uri: uri } : {}) });
    expect((await exchange(await codeFor(false))).status).toBe(200);
    expect((await exchange(await codeFor(false), CALLBACK)).status).toBe(200);
    expect((await exchange(await codeFor(true))).status).toBe(400);
  });

  it("refuses a garbled Basic header without throwing", async () => {
    const { form } = setup();
    const res = await form("/oauth/token", { grant_type: "authorization_code" }, { authorization: `Basic ${Buffer.from("%E0%A4%A:").toString("base64")}` });
    expect(res.status).toBe(401);
  });

  it("takes the client id from HTTP Basic", async () => {
    const { signIn, form } = setup();
    const { clientId, location } = await signIn();
    const res = await form(
      "/oauth/token",
      { grant_type: "authorization_code", code: location!.searchParams.get("code")!, redirect_uri: CALLBACK, code_verifier: VERIFIER },
      { authorization: `Basic ${Buffer.from(`${clientId}:`).toString("base64")}` },
    );
    expect(res.status).toBe(200);
  });

  it("ends a session after its lifetime, and when the user leaves the allowlist", async () => {
    const env = setup();
    const { clientId, location } = await env.signIn();
    const tok = (await (
      await env.form("/oauth/token", { grant_type: "authorization_code", code: location!.searchParams.get("code")!, redirect_uri: CALLBACK, client_id: clientId, code_verifier: VERIFIER })
    ).json()) as { access_token: string; refresh_token: string };
    env.advance(ACCESS_TOKEN_TTL_SECONDS * 1000);
    expect(env.server.verify(`Bearer ${tok.access_token}`)).toBeUndefined();
    env.advance((SESSION_TTL_SECONDS - ACCESS_TOKEN_TTL_SECONDS) * 1000);
    const late = await env.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, client_id: clientId });
    expect(late.status).toBe(400);

    // Same key, a narrower list: tokens minted under the old list stop working.
    const wide = setup();
    const s = await wide.signIn();
    const t = (await (
      await wide.form("/oauth/token", { grant_type: "authorization_code", code: s.location!.searchParams.get("code")!, redirect_uri: CALLBACK, client_id: s.clientId, code_verifier: VERIFIER })
    ).json()) as { access_token: string };
    expect(wide.server.verify(`Bearer ${t.access_token}`)).toBeDefined();
    const narrow = createOAuthServer({ ...config, allowedUsers: ["someone@acme.example"] });
    expect(narrow.verify(`Bearer ${t.access_token}`)).toBeUndefined();
  });

  it("refuses a user off the allowlist at sign-in", async () => {
    const { signIn } = setup({ names: ["sub-2", "dev@evil.example"] });
    const { location } = await signIn();
    expect(location!.searchParams.get("error")).toBe("access_denied");
    expect(location!.searchParams.get("code")).toBeNull();
    expect(location!.searchParams.get("state")).toBe("client-state");
  });

  it("refuses a callback without the browser's cookie", async () => {
    const { signIn } = setup();
    expect((await signIn({ cookie: null })).back.status).toBe(400);
    expect((await signIn({ cookie: "__Host-renovate-mcp-x=y" })).back.status).toBe(400);
  });

  it("passes an upstream failure back as server_error", async () => {
    const { signIn } = setup();
    const { location } = await signIn({ code: "bad" });
    expect(location!.searchParams.get("error")).toBe("server_error");
  });

  it("never redirects to an unregistered or unlisted callback", async () => {
    const { register, call } = setup();
    const clientId = (await register()).body.client_id as string;
    const q = (over: Record<string, string>) =>
      `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", ...over })}`;
    expect((await call("GET", q({ redirect_uri: "https://evil.example/cb" }))).status).toBe(400);
    expect((await call("GET", q({ client_id: "nope" }))).status).toBe(400);
    // On the list once, now removed: no redirect either.
    const shrunk = createOAuthServer({ ...config, redirectUris: ["http://127.0.0.1/callback"] });
    const res = await shrunk.handle(new Request(new URL(q({}), "http://localhost")), "/oauth/authorize");
    expect(res.status).toBe(400);
    // Known client and callback, bad request: redirect with an error.
    const noPkce = await call("GET", q({ code_challenge_method: "plain" }));
    expect(noPkce.status).toBe(302);
    expect(new URL(noPkce.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
    const otherResource = await call("GET", q({ resource: "https://other.example.com/mcp" }));
    expect(new URL(otherResource.headers.get("location")!).searchParams.get("error")).toBe("invalid_target");
  });

  it("challenges with the resource metadata", () => {
    const { server } = setup();
    expect(server.challenge(false)).toBe('Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"');
    expect(server.challenge(true)).toContain('error="invalid_token"');
  });
});
