import { describe, it, expect } from "vitest";
import { errorResult, structuredResult } from "../../src/lib/toolResults.js";

describe("structuredResult", () => {
  it("returns the value as structuredContent and as indented JSON text", () => {
    const value = { clean: false, findings: [{ ruleId: "x" }] };
    const result = structuredResult(value);
    expect(result.structuredContent).toBe(value);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(value, null, 2) }]);
    expect(result).not.toHaveProperty("isError");
  });
});

describe("errorResult", () => {
  it("returns a text-only error result", () => {
    expect(errorResult("boom")).toEqual({ isError: true, content: [{ type: "text", text: "boom" }] });
  });
});
