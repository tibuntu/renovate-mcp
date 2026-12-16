import { describe, it, expect, afterEach } from "vitest";
import { startServer, type McpSession } from "../helpers/mcpSession.js";
import { startService } from "../helpers/serviceSession.js";

// Wording that tells the model how to behave instead of saying what the tool does.
// That guidance belongs in the server instructions (src/index.ts) or in tool results.
const DIRECTIVES = [
  /\bMUST\b/,
  /\b(IMPORTANT|CRITICAL):/i,
  /\b(ask|tell|remind|inform|confirm(ed)? with) the user\b/i,
  /\bcall (this|it)( tool)? first\b/i,
  /\b(do not|don't|never) (call|use|infer)\b/i,
  /\byou (should|must)\b/i,
  /\bbefore considering\b/i,
];

function collectDescriptions(node: unknown, path: string, out: Map<string, string>): void {
  if (Array.isArray(node)) {
    node.forEach((child, i) => collectDescriptions(child, `${path}[${i}]`, out));
  } else if (node && typeof node === "object") {
    for (const [key, child] of Object.entries(node)) {
      if (key === "description" && typeof child === "string") out.set(`${path}.description`, child);
      else collectDescriptions(child, `${path}.${key}`, out);
    }
  }
}

type Session = Pick<McpSession, "close"> & { request<T>(method: string): Promise<{ result?: T }> };
const MODES: Array<[string, () => Promise<Session>]> = [
  ["stdio", () => startServer()],
  ["service", () => startService()],
  ["service with a write token", () => startService({ RENOVATE_MCP_WRITE_TOKEN: "guard-write-token" })],
];

let session: Session;

afterEach(async () => {
  if (session) await session.close();
});

describe("tool descriptions", () => {
  it("collects descriptions at any depth of a schema", () => {
    const out = new Map<string, string>();
    collectDescriptions(
      { properties: { a: { description: "outer", items: [{ description: "inner" }] } } },
      "inputSchema",
      out,
    );
    expect([...out.values()].sort()).toEqual(["inner", "outer"]);
    expect([...out.keys()].sort()).toEqual([
      "inputSchema.properties.a.description",
      "inputSchema.properties.a.items[0].description",
    ]);
  });

  it.each(MODES)("describe the tool without instructing the model (%s)", async (_mode, start) => {
    session = await start();
    const res = await session.request<{
      tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
    }>("tools/list");
    const tools = res.result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const tool of tools) {
      const descs = new Map<string, string>([["description", tool.description ?? ""]]);
      collectDescriptions(tool.inputSchema, "inputSchema", descs);
      for (const [where, text] of descs) {
        for (const re of DIRECTIVES) {
          const hit = text.match(re);
          if (hit) violations.push(`${tool.name} ${where}: "${hit[0]}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
