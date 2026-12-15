import { describe, expect, it } from "vitest";
import { buildServer } from "../../src/server.js";
import { STDIO_MODE } from "../../src/lib/serverMode.js";
import { checkSetup } from "../../src/lib/setupCheck.js";

describe("buildServer", () => {
  it("builds a fresh server per call", async () => {
    const setup = await checkSetup();
    const a = buildServer(STDIO_MODE, setup);
    const b = buildServer(STDIO_MODE, setup);
    expect(a).not.toBe(b);
  });
});
