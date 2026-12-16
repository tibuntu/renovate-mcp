import { describe, it, expect, afterEach } from "vitest";
import { startServer, type McpSession } from "../helpers/mcpSession.js";
import { startService } from "../helpers/serviceSession.js";

// Every client that loads tool schemas up front pays for this payload on every request.
// Raise the ceiling in the same commit as the change that needs it, and say why there.
// 54,000 → 56,500: outputSchemas for lint_config and explain_schedule (+~2,450).
// 56,500 → 56,800: test_package_rules' `verbose` input and lint_config's `warnings`
// output field (+~300, after trimming the descriptions they touched).
const MAX_TOOLS_LIST_CHARS = 56_800;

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

describe("tools/list size", () => {
  it.each(MODES)("stays within the budget (%s)", async (_mode, start) => {
    session = await start();
    const res = await session.request<{ tools: Array<{ name: string }> }>("tools/list");
    const sizes = (res.result?.tools ?? [])
      .map((t) => ({ name: t.name, chars: JSON.stringify(t).length }))
      .sort((a, b) => b.chars - a.chars);
    expect(sizes.length).toBeGreaterThan(0);
    const total = sizes.reduce((n, s) => n + s.chars, 0);
    expect(
      total,
      `tools/list is ${total} chars; per tool: ${sizes.map((s) => `${s.name}=${s.chars}`).join(", ")}. Trim a description (detail belongs in docs/tools.md) or raise MAX_TOOLS_LIST_CHARS in the same commit.`,
    ).toBeLessThanOrEqual(MAX_TOOLS_LIST_CHARS);
  });

  it("dry_run's description still names what a caller needs", async () => {
    session = await startServer();
    const res = await session.request<{ tools: Array<{ name: string; description?: string }> }>("tools/list");
    const description = res.result?.tools.find((t) => t.name === "dry_run")?.description ?? "";
    for (const s of ["reportOutputPath", "presetPlatform", "configContent", "docs/tools.md#dry_run"]) {
      expect(description, s).toContain(s);
    }
  });
});
