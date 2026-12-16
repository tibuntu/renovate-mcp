#!/usr/bin/env node
// Drive a running `renovate-mcp serve` over HTTP: probes, initialize,
// tools/list and two tools/call. Usage: node scripts/smoke-test-service.mjs <baseUrl>
// Used by scripts/smoke-test-image.sh against the container image.

const base = (process.argv[2] ?? "").replace(/\/$/, "");
const DEADLINE_MS = 60_000;
const started = Date.now();

function fail(msg) {
  console.error(`service smoke test failed: ${msg}`);
  process.exit(1);
}

if (!base) fail("usage: smoke-test-service.mjs <baseUrl>");
setTimeout(() => fail(`deadline of ${DEADLINE_MS}ms exceeded`), DEADLINE_MS).unref();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function status(path) {
  try {
    return (await fetch(base + path)).status;
  } catch {
    return 0;
  }
}

// Parse a JSON body or an SSE stream (`data: {...}` lines) into the JSON-RPC message.
function parse(text, contentType) {
  if (contentType.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .filter(Boolean);
    if (data.length === 0) fail(`empty SSE body: ${text}`);
    return JSON.parse(data[data.length - 1]);
  }
  return JSON.parse(text);
}

let id = 0;
let session;
async function rpc(method, params) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(session ? { "mcp-session-id": session } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  session ??= res.headers.get("mcp-session-id") ?? undefined;
  const text = await res.text();
  if (!res.ok) fail(`${method} -> HTTP ${res.status}: ${text}`);
  const msg = parse(text, res.headers.get("content-type") ?? "");
  if (msg.error) fail(`${method} -> ${JSON.stringify(msg.error)}`);
  return msg.result;
}

while ((await status("/readyz")) !== 200) {
  if (Date.now() - started > DEADLINE_MS - 2000) fail("/readyz never returned 200");
  await sleep(500);
}
if ((await status("/healthz")) !== 200) fail("/healthz did not return 200");

const init = await rpc("initialize", {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "smoke", version: "0" },
});
if (init?.serverInfo?.name !== "renovate-mcp") {
  fail(`unexpected serverInfo.name: ${JSON.stringify(init?.serverInfo?.name)}`);
}

const names = (await rpc("tools/list", {})).tools.map((t) => t.name);
if (names.length !== 18) fail(`expected 18 tools, got ${names.length}: ${names.join(", ")}`);
if (names.includes("write_config")) fail("write_config must not be offered in service mode");
if (!names.includes("dry_run")) fail("dry_run missing from tools/list");

const valid = await rpc("tools/call", {
  name: "validate_config",
  arguments: { configContent: { extends: ["config:recommended"] } },
});
if (valid.isError) fail(`validate_config returned an error: ${JSON.stringify(valid)}`);

const refused = await rpc("tools/call", {
  name: "read_config",
  arguments: { repo: "not-allowed/repo" },
});
const refusedText = (refused.content ?? []).map((c) => c.text ?? "").join("\n");
if (refused.isError !== true || !refusedText.includes("allowlist")) {
  fail(`read_config on a non-allowed repo was not refused: ${JSON.stringify(refused)}`);
}

console.log("service smoke test passed");
