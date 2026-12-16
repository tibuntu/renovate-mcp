import { describe, it, expect } from "vitest";
import { initPlatform } from "renovate/dist/modules/platform/local/index.js";

// Service mode forces `platform=local` and relies on Renovate capping such a run
// at lookup. A full run would execute repository content (artifact updates such
// as a repository's own `gradlew`, `postUpgradeTasks`) in a process tree whose
// environment holds the shared tokens. If this fails on a newer Renovate, make
// service-mode `dry_run` refuse `dryRunMode: "full"` itself BEFORE adopting that
// version, and update docs/security.md.
describe("Renovate local platform dry-run cap", () => {
  it.each(["full", "lookup", undefined, null])("caps dryRun=%s at lookup", async (dryRun) => {
    expect((await initPlatform({ dryRun })).dryRun).toBe("lookup");
  });

  it("keeps extract", async () => {
    expect((await initPlatform({ dryRun: "extract" })).dryRun).toBe("extract");
  });
});
