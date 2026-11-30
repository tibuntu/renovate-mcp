import { readFileSync } from "node:fs";
import { describe, it, expect, afterEach } from "vitest";
import { startServer, type McpSession } from "../helpers/mcpSession.js";

const read = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

let session: McpSession;

afterEach(async () => {
  if (session) await session.close();
});

async function toolNames(): Promise<string[]> {
  session = await startServer();
  const res = await session.request<{ tools: Array<{ name: string }> }>("tools/list");
  return (res.result?.tools ?? []).map((t) => t.name).sort();
}

describe("docs stay in sync with the registered tools", () => {
  it("README tool table has one row per tool, linked to its own section", async () => {
    const readme = read("README.md");
    const table = readme.slice(readme.indexOf("## Tools & resources"), readme.indexOf("**Prompts.**"));
    const rows = [...table.matchAll(/^\| \[`([a-z_]+)`\]\(docs\/tools\.md#([a-z_]+)\) \|/gm)];
    expect(rows.map((m) => m[1]!).sort()).toEqual(await toolNames());
    for (const m of rows) expect(m[2], `README row for ${m[1]}`).toBe(m[1]);
  });

  it("docs/tools.md has one section per tool", async () => {
    const sections = [...read("docs/tools.md").matchAll(/^## `([a-z_]+)`$/gm)].map((m) => m[1]!);
    expect(sections.sort()).toEqual(await toolNames());
  });

  it("docs/tools.md keeps the write_config contract strings verbatim", () => {
    const doc = read("docs/tools.md");
    for (const s of [
      "json5-not-jsonc-compatible",
      "existing-file-unparseable",
      "package-json-missing",
      "YES_OVERRIDE_VALIDATION",
    ]) {
      expect(doc, s).toContain(s);
    }
  });
});
