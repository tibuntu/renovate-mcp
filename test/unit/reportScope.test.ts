import { describe, it, expect } from "vitest";
import { isOmittedReport, matchesPackageFile, omittedReport, selectReport } from "../../src/lib/reportScope.js";

const dep = (name: string, extra: Record<string, unknown> = {}) => ({ depName: name, updates: [], ...extra });
const report = {
  problems: [{ level: "warn", message: "top" }],
  repositories: {
    "acme/app": {
      problems: [],
      packageFiles: {
        npm: [
          { packageFile: "package.json", deps: [dep("a", { updates: [{ newVersion: "2" }] }), dep("b")] },
          { packageFile: "apps/web/package.json", deps: [dep("c"), dep("d", { warnings: [{ message: "401" }] })] },
          { packageFile: "apps/api/package.json", deps: [dep("e")] },
        ],
        dockerfile: [{ packageFile: "Dockerfile", deps: [dep("node")] }],
      },
      branches: [
        { branchName: "renovate/a", upgrades: [{ depName: "a", packageFile: "package.json" }] },
        { branchName: "renovate/x", upgrades: [{ depName: "x", packageFile: "apps/api/package.json" }] },
      ],
    },
  },
};
type R = typeof report;
const files = (r: unknown, manager = "npm") =>
  ((r as R).repositories["acme/app"].packageFiles as Record<string, Array<{ packageFile: string }>>)[manager]?.map(
    (f) => f.packageFile,
  );

describe("matchesPackageFile", () => {
  it("matches exact paths and `/`-terminated prefixes only", () => {
    expect(matchesPackageFile("apps/web/package.json", ["apps/"])).toBe(true);
    expect(matchesPackageFile("apps/web/package.json", ["apps"])).toBe(false);
    expect(matchesPackageFile("package.json", ["package.json"])).toBe(true);
    expect(matchesPackageFile("x/package.json", ["package.json"])).toBe(false);
    expect(matchesPackageFile(undefined, ["a"])).toBe(false);
    expect(matchesPackageFile("any", undefined)).toBe(true);
  });
});

describe("selectReport", () => {
  it("returns the report itself for scope all without a filter", () => {
    expect(selectReport(report, { scope: "all" })).toBe(report);
  });

  it("keeps deps with an update or a warning under scope updates", () => {
    const r = selectReport(report, { scope: "updates" }) as R;
    const npm = r.repositories["acme/app"].packageFiles.npm;
    expect(npm.map((f) => [f.packageFile, f.deps.map((d) => d.depName)])).toEqual([
      ["package.json", ["a"]],
      ["apps/web/package.json", ["d"]],
    ]);
    expect(files(r, "dockerfile")).toBeUndefined();
    expect(r.repositories["acme/app"].branches).toHaveLength(2);
    expect(r.problems).toEqual(report.problems);
    // The input is not changed.
    expect(report.repositories["acme/app"].packageFiles.npm[0]?.deps).toHaveLength(2);
  });

  it("filters package files and branch upgrades by packageFiles", () => {
    const r = selectReport(report, { scope: "all", packageFiles: ["apps/"] }) as R;
    expect(files(r)).toEqual(["apps/web/package.json", "apps/api/package.json"]);
    expect(files(r, "dockerfile")).toBeUndefined();
    expect(r.repositories["acme/app"].branches.map((b) => b.branchName)).toEqual(["renovate/x"]);
  });

  it("passes through what is not a report", () => {
    expect(selectReport(null, { scope: "updates" })).toBeNull();
    expect(selectReport({ x: 1 }, { scope: "updates" })).toEqual({ x: 1 });
  });
});

describe("omittedReport", () => {
  it("counts and lists package files, most updates first", () => {
    const o = omittedReport(report, 999, 100);
    expect(o).toMatchObject({ omitted: true, bytes: 999, maxBytes: 100, repoCount: 1, depCount: 6, updateCount: 1, packageFileCount: 4 });
    expect((o.packageFiles as Array<{ packageFile: string }>).map((f) => f.packageFile)).toEqual([
      "package.json",
      "apps/api/package.json",
      "apps/web/package.json",
      "Dockerfile",
    ]);
  });

  it("is recognised bare and inside a dry_run summary, and a real report is not", () => {
    const o = omittedReport(report, 1, 1);
    expect(isOmittedReport(o)).toBe(true);
    expect(isOmittedReport({ ok: true, report: o })).toBe(true);
    expect(isOmittedReport(report)).toBe(false);
    expect(isOmittedReport({ ok: true, report })).toBe(false);
  });
});
