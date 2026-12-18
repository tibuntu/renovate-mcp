import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { s256 } from "../../src/lib/oauthSeal.js";
import { fetchStubEnv, readFetchLog } from "../helpers/fetchStub.js";
import { makeFakeGit, runServe, SERVICE_TEST_ENV, startService, type ServiceSession } from "../helpers/serviceSession.js";

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CONNECTOR_ORIGIN = "https://claude.ai";
const CLIENT_SECRET = "gh-client-s3cret-value";
const SIGNING_KEY = "signing-key-".repeat(4);
const VERIFIER = "v".repeat(43);

const OAUTH_ENV = {
  RENOVATE_MCP_ALLOW_UNAUTHENTICATED: "",
  RENOVATE_MCP_AUTH_TOKEN: "static-tok",
  RENOVATE_MCP_PUBLIC_URL: "https://mcp.example.com",
  RENOVATE_MCP_OAUTH_PROVIDER: "github",
  RENOVATE_MCP_OAUTH_CLIENT_ID: "Iv1.renovate",
  RENOVATE_MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
  RENOVATE_MCP_OAUTH_SIGNING_KEY: SIGNING_KEY,
  RENOVATE_MCP_OAUTH_ALLOWED_USERS: '["octocat"]',
  RENOVATE_MCP_OAUTH_REDIRECT_URIS: JSON.stringify([CALLBACK]),
  RENOVATE_MCP_ALLOWED_ORIGINS: JSON.stringify([CONNECTOR_ORIGIN]),
};

let root: string;
let s: ServiceSession | undefined;
beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "svc-oauth-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
afterEach(async () => {
  await s?.close();
  s = undefined;
});

const toolsList = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
const mcpPost = (session: ServiceSession, headers: Record<string, string> = {}) =>
  fetch(`${session.baseUrl}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: toolsList,
  });

async function startWithGitHub(user: { login: string; id: number } = { login: "octocat", id: 583231 }, extra: Record<string, string> = {}) {
  const log = path.join(root, `fetch-${Date.now()}-${Math.random()}.log`);
  const session = await startService({
    ...OAUTH_ENV,
    ...fetchStubEnv(
      {
        "https://github.com/login/oauth/access_token": { body: { access_token: "gho_upstream", token_type: "bearer" } },
        "https://api.github.com/user": { body: user },
      },
      log,
    ),
    ...extra,
  });
  return { session, log };
}

/** register → authorize → (GitHub) → callback, as a connector and its user's browser would. */
async function signIn(session: ServiceSession) {
  const reg = await fetch(`${session.baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: CONNECTOR_ORIGIN },
    body: JSON.stringify({ redirect_uris: [CALLBACK], client_name: "Claude", token_endpoint_auth_method: "none" }),
  });
  expect(reg.status).toBe(201);
  expect(reg.headers.get("access-control-allow-origin")).toBe(CONNECTOR_ORIGIN);
  const clientId = ((await reg.json()) as { client_id: string }).client_id;

  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: s256(VERIFIER),
    code_challenge_method: "S256",
    state: "connector-state",
    resource: "https://mcp.example.com/mcp",
  });
  const auth = await fetch(`${session.baseUrl}/oauth/authorize?${q}`, { redirect: "manual" });
  expect(auth.status).toBe(302);
  const upstream = new URL(auth.headers.get("location")!);
  expect(upstream.origin + upstream.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(upstream.searchParams.get("client_id")).toBe("Iv1.renovate");
  expect(upstream.searchParams.get("redirect_uri")).toBe("https://mcp.example.com/oauth/callback");
  const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;

  const cb = new URLSearchParams({ code: "github-code", state: upstream.searchParams.get("state")! });
  const back = await fetch(`${session.baseUrl}/oauth/callback?${cb}`, { redirect: "manual", headers: { cookie } });
  expect(back.status).toBe(302);
  return { clientId, location: new URL(back.headers.get("location")!) };
}

describe("service mode OAuth (hosted connectors)", () => {
  it("signs in through GitHub and serves /mcp on the issued token, next to the static token", async () => {
    const { session, log } = await startWithGitHub();
    s = session;

    const meta = await fetch(`${s.baseUrl}/.well-known/oauth-protected-resource/mcp`);
    expect(await meta.json()).toMatchObject({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://mcp.example.com"] });
    const unauth = await mcpPost(s);
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
    );

    const { clientId, location } = await signIn(s);
    expect(location.origin + location.pathname).toBe(CALLBACK);
    expect(location.searchParams.get("state")).toBe("connector-state");
    const code = location.searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tokenRes = await fetch(`${s.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: CONNECTOR_ORIGIN },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: clientId, code_verifier: VERIFIER }),
    });
    expect(tokenRes.status).toBe(200);
    const { access_token } = (await tokenRes.json()) as { access_token: string };

    const list = await s.request<{ tools: unknown[] }>("tools/list", undefined, { headers: { Authorization: `Bearer ${access_token}` } });
    expect(list.result?.tools.length).toBeGreaterThan(0);
    expect((await mcpPost(s, { Authorization: "Bearer static-tok" })).status).toBe(200);
    const forged = await mcpPost(s, { Authorization: `Bearer ${access_token.slice(0, -2)}xx` });
    expect(forged.status).toBe(401);
    expect(forged.headers.get("www-authenticate")).toContain('error="invalid_token"');

    const requests = await readFetchLog(log);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://github.com/login/oauth/access_token",
      "GET https://api.github.com/user",
    ]);
    expect(requests[1]!.authorization).toBe("Bearer gho_upstream");
    expect(s.stderr).toContain("oauth event=sign_in user=octocat");
    expect(s.stderr).not.toContain(CLIENT_SECRET);
    expect(s.stderr).not.toContain("gho_upstream");
  });

  it("refuses a GitHub user off the allowlist", async () => {
    const { session } = await startWithGitHub({ login: "mallory", id: 1 });
    s = session;
    const { location } = await signIn(s);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
    expect(s.stderr).toContain("oauth event=sign_in_refused user=mallory");
  });

  it("answers CORS for listed origins only, and keeps secrets from children", async () => {
    const gitBin = await makeFakeGit(root);
    const dump = path.join(root, "git-dump.jsonl");
    const { session } = await startWithGitHub(undefined, { RENOVATE_MCP_GIT_BIN: gitBin, FAKE_GIT_DUMP: dump });
    s = session;

    const preflight = (origin: string, p = "/mcp") =>
      fetch(`${s!.baseUrl}${p}`, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization, content-type" },
      });
    const ok = await preflight(CONNECTOR_ORIGIN);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("access-control-allow-origin")).toBe(CONNECTOR_ORIGIN);
    expect(ok.headers.get("access-control-allow-headers")).toContain("Authorization");
    expect(ok.headers.get("access-control-allow-credentials")).toBeNull();
    expect((await preflight(CONNECTOR_ORIGIN, "/oauth/token")).headers.get("access-control-allow-origin")).toBe(CONNECTOR_ORIGIN);
    expect((await preflight("https://evil.example")).status).toBe(403);

    // A browser must be able to read the 401's challenge to find the metadata.
    const unauth = await mcpPost(s, { origin: CONNECTOR_ORIGIN });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("access-control-allow-origin")).toBe(CONNECTOR_ORIGIN);
    expect(unauth.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");

    const probe = await s.request<{ content: { text: string }[] }>(
      "tools/call",
      { name: "check_setup", arguments: { repo: "acme/app", probe: true } },
      { headers: { Authorization: "Bearer static-tok" } },
    );
    const text = probe.result!.content[0]!.text;
    expect(JSON.parse(text.slice(text.indexOf("\n{") + 1))).toMatchObject({ authRequired: true, oauth: "github" });
    const lines = (await readFile(dump, "utf8")).split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect((JSON.parse(line) as { leaked: string[] }).leaked).toEqual([]);
  });

  it("discovers an OIDC provider and refuses an ID token for another sign-in", async () => {
    const issuer = "https://idp.example.com/realms/eng";
    const idToken = `e30.${Buffer.from(JSON.stringify({ iss: issuer, aud: "renovate-mcp", exp: 4_000_000_000, nonce: "not-this-one", sub: "s1" })).toString("base64url")}.x`;
    s = await startService({
      ...OAUTH_ENV,
      RENOVATE_MCP_OAUTH_PROVIDER: "oidc",
      RENOVATE_MCP_OAUTH_ISSUER: issuer,
      RENOVATE_MCP_OAUTH_CLIENT_ID: "renovate-mcp",
      ...fetchStubEnv({
        [`${issuer}/.well-known/openid-configuration`]: {
          body: { issuer, authorization_endpoint: `${issuer}/protocol/openid-connect/auth`, token_endpoint: `${issuer}/protocol/openid-connect/token` },
        },
        [`${issuer}/protocol/openid-connect/token`]: { body: { access_token: "x", id_token: idToken } },
      }),
    });
    const reg = await fetch(`${s.baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [CALLBACK] }),
    });
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: s256(VERIFIER), code_challenge_method: "S256" });
    const auth = await fetch(`${s.baseUrl}/oauth/authorize?${q}`, { redirect: "manual" });
    const upstream = new URL(auth.headers.get("location")!);
    expect(upstream.origin + upstream.pathname).toBe(`${issuer}/protocol/openid-connect/auth`);
    expect(upstream.searchParams.get("nonce")).toBeTruthy();
    const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
    const back = await fetch(`${s.baseUrl}/oauth/callback?${new URLSearchParams({ code: "c", state: upstream.searchParams.get("state")! })}`, {
      redirect: "manual",
      headers: { cookie },
    });
    expect(new URL(back.headers.get("location")!).searchParams.get("error")).toBe("server_error");
    expect(s.stderr).toContain("nonce does not match");
  });

  it.each([
    [{ RENOVATE_MCP_PUBLIC_URL: "" }, "RENOVATE_MCP_PUBLIC_URL"],
    [{ RENOVATE_MCP_OAUTH_REDIRECT_URIS: "" }, "RENOVATE_MCP_OAUTH_REDIRECT_URIS"],
    [{ RENOVATE_MCP_ALLOW_UNAUTHENTICATED: "true" }, "RENOVATE_MCP_ALLOW_UNAUTHENTICATED"],
  ])("refuses to start with %j", async (env, needle) => {
    const res = await runServe({ ...SERVICE_TEST_ENV, ...OAUTH_ENV, ...env });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(needle);
    expect(res.stderr).not.toContain(CLIENT_SECRET);
    expect(res.stderr.trim().split("\n")).toHaveLength(1);
  });
});
