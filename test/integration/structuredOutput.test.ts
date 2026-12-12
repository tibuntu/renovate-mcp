import { describe, it, expect, afterEach } from "vitest";
import { startServer, type McpSession } from "../helpers/mcpSession.js";

/**
 * Tools that declare an `outputSchema` return their result twice: as
 * `structuredContent` (validated by the SDK) and as indented JSON text for
 * clients without structured-output support. See docs/architecture.md#mcp-sdk-conventions.
 */

// The tools that declare an outputSchema. Adding one here is a contract change:
// document its output shape in docs/tools.md in the same commit.
const STRUCTURED_TOOLS = ["explain_schedule", "lint_config"];

const REQUEST_TIMEOUT_MS = 60_000; // explain_schedule cold-loads Renovate in a worker

type CallResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

let session: McpSession;

afterEach(async () => {
  if (session) await session.close();
});

async function call(name: string, args: Record<string, unknown>): Promise<CallResult> {
  const res = await session.request<CallResult>("tools/call", { name, arguments: args });
  return res.result!;
}

function expectStructured(result: CallResult): Record<string, unknown> {
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toBeDefined();
  expect(result.content).toHaveLength(1);
  // Same document in both places, and the text stays indented for human readers.
  expect(result.content[0]!.text).toBe(JSON.stringify(result.structuredContent, null, 2));
  return result.structuredContent!;
}

describe("structured tool output", () => {
  it("advertises an object outputSchema exactly on the structured tools", async () => {
    session = await startServer();
    const res = await session.request<{
      tools: Array<{ name: string; outputSchema?: { type?: string } }>;
    }>("tools/list");
    const tools = res.result?.tools ?? [];
    const withSchema = tools.filter((t) => t.outputSchema).map((t) => t.name).sort();
    expect(withSchema).toEqual(STRUCTURED_TOOLS);
    for (const t of tools.filter((t) => t.outputSchema)) {
      expect(t.outputSchema!.type, t.name).toBe("object");
    }
  });

  it("lint_config returns its findings as structuredContent", async () => {
    session = await startServer();
    const body = expectStructured(
      await call("lint_config", {
        configContent: { packageRules: [{ matchPackageNames: ["/foo"], groupName: "g" }] },
      }),
    );
    expect(body.clean).toBe(false);
    expect(body.findings).toEqual([
      expect.objectContaining({ ruleId: "dead-regex-missing-slash", severity: expect.any(String) }),
    ]);
  });

  it("lint_config returns clean:true as structuredContent for a clean config", async () => {
    session = await startServer();
    const body = expectStructured(await call("lint_config", { configContent: {} }));
    expect(body).toEqual({ clean: true, findings: [] });
  });

  it("explain_schedule returns its windows as structuredContent", async () => {
    session = await startServer({}, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    const body = expectStructured(
      await call("explain_schedule", {
        schedule: "before 4am on Monday",
        timezone: "Europe/Berlin",
        from: "2026-10-29T12:00:00Z",
        count: 1,
      }),
    );
    expect(body.valid).toBe(true);
    expect(body.windows).toHaveLength(1);
  });

  it("explain_schedule's invalid-schedule result still matches its schema", async () => {
    session = await startServer({}, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    const body = expectStructured(await call("explain_schedule", { schedule: "every blue moon" }));
    expect(body.valid).toBe(false);
    expect(typeof body.error).toBe("string");
    expect(typeof body.renovateBehavior).toBe("string");
  });

  it("error results carry no structuredContent", async () => {
    session = await startServer();
    const lint = await call("lint_config", {});
    expect(lint.isError).toBe(true);
    expect(lint.structuredContent).toBeUndefined();
    const schedule = await call("explain_schedule", { schedule: "at any time", from: "not a date" });
    expect(schedule.isError).toBe(true);
    expect(schedule.structuredContent).toBeUndefined();
  });
});
