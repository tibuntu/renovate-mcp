import { resolve } from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import matchers from "renovate/dist/util/package-rules/matchers.js";
import {
  analyzePackageRules,
  detectLegacyKeys,
  suppliedFieldsOf,
  MATCHER_META,
  resolvePackageRules,
  toMatchedRule,
  type RuleAnalysis,
} from "../../src/lib/packageRulesAnalysis.js";

describe("MATCHER_META coverage (tied to the registry)", () => {
  it("covers exactly the matchers in Renovate's registry", () => {
    expect(Object.keys(MATCHER_META).sort()).toEqual(
      matchers.map((m) => m.constructor.name).sort(),
    );
  });
});

describe("suppliedFieldsOf", () => {
  it("includes only present, non-undefined fields", () => {
    const s = suppliedFieldsOf({ depName: "x", datasource: undefined, manager: "npm" });
    expect(s.has("depName")).toBe(true);
    expect(s.has("manager")).toBe(true);
    expect(s.has("datasource")).toBe(false);
  });
});

describe("analyzePackageRules — faithful classification", () => {
  it("records a clean match with its contribution", async () => {
    const { matchQuality, contexts } = await analyzePackageRules(
      [{ matchPackageNames: ["lodash"], automerge: true }],
      [{ packageName: "lodash", depName: "lodash" }],
    );
    expect(matchQuality).toBe("faithful");
    const rule = contexts[0]!.rules[0]!;
    expect(rule.matched).toBe(true);
    expect(rule.matchedBy).toContain("matchPackageNames");
    expect(rule.contributedConfig).toEqual({ automerge: true });
  });

  it("distinguishes a real non-match (field supplied) from unevaluatable (field absent)", async () => {
    const rules = [{ matchDatasources: ["docker"], automerge: true }];
    const { contexts } = await analyzePackageRules(rules, [
      { datasource: "npm", depName: "x" }, // supplied → trustworthy false
      { depName: "x" }, // datasource absent → unevaluatable
    ]);

    const supplied = contexts[0]!.rules[0]!;
    expect(supplied.matched).toBe(false);
    expect(supplied.decidedBy).toContain("matchDatasources");
    expect(supplied.unevaluatable).toHaveLength(0);

    const missing = contexts[1]!.rules[0]!;
    expect(missing.matched).toBe(false);
    expect(missing.decidedBy).not.toContain("matchDatasources");
    expect(missing.unevaluatable).toEqual([
      expect.objectContaining({
        matcher: "matchDatasources",
        reason: "missing-input-field",
      }),
    ]);
  });

  it("classifies matchConfidence as needs-merge-confidence-api", async () => {
    const { contexts } = await analyzePackageRules(
      [{ matchConfidence: ["high"], automerge: true }],
      [{ depName: "x" }],
    );
    const rule = contexts[0]!.rules[0]!;
    expect(rule.matched).toBe(false);
    expect(rule.unevaluatable).toEqual([
      expect.objectContaining({
        matcher: "matchConfidence",
        reason: "needs-merge-confidence-api",
      }),
    ]);
  });

  it("flags matchJsonata as advisory even when it matches", async () => {
    const { contexts } = await analyzePackageRules(
      [{ matchJsonata: ["datasource = 'npm'"], automerge: true }],
      [{ datasource: "npm", depName: "x" }],
    );
    const rule = contexts[0]!.rules[0]!;
    expect(rule.matched).toBe(true);
    expect(rule.matchedBy).toContain("matchJsonata");
    expect(rule.unevaluatable).toEqual([
      expect.objectContaining({
        matcher: "matchJsonata",
        reason: "jsonata-may-reference-computed-fields",
      }),
    ]);
  });
});

describe("detectLegacyKeys", () => {
  it("warns about deprecated matcher keys and points at migrate_config", () => {
    const warnings = detectLegacyKeys([
      { matchPackagePatterns: ["^@types/"], automerge: true },
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/matchPackagePatterns/);
    expect(warnings[0]).toMatch(/migrate_config/);
  });

  it("covers every PackageRulesMigration key, folds included (generated list)", () => {
    const [warning] = detectLegacyKeys([
      { excludePackageNames: ["bar"], matchDepPrefixes: ["@x/"], managers: ["npm"], enabled: false },
    ]);
    expect(warning).toMatch(/excludePackageNames/);
    expect(warning).toMatch(/matchDepPrefixes/);
    expect(warning).toMatch(/managers/);
  });

  it("is silent for fully-migrated configs", () => {
    expect(detectLegacyKeys([{ matchPackageNames: ["x"] }])).toEqual([]);
  });

  it("surfaces the legacy warning through analyzePackageRules", async () => {
    const { warnings } = await analyzePackageRules(
      [{ matchPackagePatterns: ["^@types/"], automerge: true }],
      [{ depName: "@types/node" }],
    );
    expect(warnings.some((w) => /matchPackagePatterns/.test(w))).toBe(true);
  });
});

describe("analyzePackageRules — rendered names", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("passes the worker's rendered block through when renderBase is given", async () => {
    const { contexts } = await analyzePackageRules(
      [{ matchPackageNames: ["lodash"], semanticCommitType: "fix" }],
      [{ packageName: "lodash", depName: "lodash", newValue: "5.0.0", updateType: "major" }],
      { renderBase: { semanticCommits: "enabled" } },
    );
    expect(contexts[0]!.rendered).toMatchObject({
      branchName: "renovate/lodash-5.x",
      commitMessage: "fix(deps): update dependency lodash to v5",
    });
  });

  it("has no rendered block on the preview fallback", async () => {
    vi.stubEnv(
      "RENOVATE_MCP_PACKAGE_RULES_WORKER_ENTRY",
      resolve(process.cwd(), "dist/lib/does-not-exist.js"),
    );
    const { matchQuality, contexts } = await analyzePackageRules(
      [{ matchPackageNames: ["lodash"] }],
      [{ packageName: "lodash" }],
      { renderBase: {} },
    );
    expect(matchQuality).toBe("preview");
    expect(contexts[0]!.rendered).toBeUndefined();
  });
});

describe("analyzePackageRules — preview fallback", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("degrades to glob-only preview when the worker is unavailable", async () => {
    vi.stubEnv(
      "RENOVATE_MCP_PACKAGE_RULES_WORKER_ENTRY",
      resolve(process.cwd(), "dist/lib/does-not-exist.js"),
    );
    const { matchQuality, warnings, contexts } = await analyzePackageRules(
      [{ matchPackageNames: ["lodash"], automerge: true }],
      [{ packageName: "lodash" }],
    );
    expect(matchQuality).toBe("preview");
    expect(warnings.some((w) => /preview/.test(w))).toBe(true);
    const rule = contexts[0]!.rules[0]!;
    expect(rule.matched).toBe(true);
    expect(rule.matchedBy).toContain("matchPackageNames");
  });

  it("treats a missing field in preview as unevaluatable, not a decisive non-match", async () => {
    vi.stubEnv(
      "RENOVATE_MCP_PACKAGE_RULES_WORKER_ENTRY",
      resolve(process.cwd(), "dist/lib/does-not-exist.js"),
    );
    // Rule needs `manager`, but the context doesn't supply it.
    const { matchQuality, contexts } = await analyzePackageRules(
      [{ matchManagers: ["npm"], automerge: true }],
      [{ depName: "x" }],
    );
    expect(matchQuality).toBe("preview");
    const rule = contexts[0]!.rules[0]!;
    expect(rule.matched).toBe(false);
    expect(rule.decidedBy).not.toContain("matchManagers");
    expect(rule.unevaluatable[0]).toMatchObject({
      matcher: "matchManagers",
      reason: "missing-input-field",
    });
  });

  it("marks rules with unsupported matchers as unevaluatable in preview", async () => {
    vi.stubEnv(
      "RENOVATE_MCP_PACKAGE_RULES_WORKER_ENTRY",
      resolve(process.cwd(), "dist/lib/does-not-exist.js"),
    );
    const { matchQuality, contexts } = await analyzePackageRules(
      [{ matchCurrentVersion: ">=1.0.0", automerge: true }],
      [{ depName: "x" }],
    );
    expect(matchQuality).toBe("preview");
    const rule = contexts[0]!.rules[0]!;
    expect(rule.matched).toBe(false);
    expect(rule.unevaluatable[0]?.matcher).toBe("matchCurrentVersion");
  });
});

describe("analyzePackageRules — preview fallback matching semantics", () => {
  // Force the preview path by pointing the worker entry at a missing file.
  function forcePreview() {
    vi.stubEnv(
      "RENOVATE_MCP_PACKAGE_RULES_WORKER_ENTRY",
      resolve(process.cwd(), "dist/lib/does-not-exist.js"),
    );
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports a decisive non-match alongside a passing matcher, with no contribution", async () => {
    forcePreview();
    const rule = { matchPackageNames: ["lodash"], matchManagers: ["npm"], automerge: true };
    const { matchQuality, contexts } = await analyzePackageRules(
      [rule],
      [{ packageName: "react", manager: "npm" }],
    );
    expect(matchQuality).toBe("preview");
    expect(contexts[0]!.rules[0]).toStrictEqual({
      index: 0,
      rule,
      matched: false,
      matchedBy: ["matchManagers"],
      decidedBy: ["matchPackageNames"],
      unevaluatable: [],
    });
  });

  it("anchors `*` globs to the whole value", async () => {
    forcePreview();
    const rule = { matchPackageNames: ["@babel/*"], automerge: true };
    const { matchQuality, contexts } = await analyzePackageRules(
      [rule],
      [{ packageName: "@babel/core" }, { packageName: "x-@babel/core" }],
    );
    expect(matchQuality).toBe("preview");
    expect(contexts[0]!.rules[0]).toStrictEqual({
      index: 0,
      rule,
      matched: true,
      matchedBy: ["matchPackageNames"],
      decidedBy: [],
      unevaluatable: [],
      contributedConfig: { automerge: true },
    });
    expect(contexts[1]!.rules[0]).toStrictEqual({
      index: 0,
      rule,
      matched: false,
      matchedBy: [],
      decidedBy: ["matchPackageNames"],
      unevaluatable: [],
    });
  });

  it("matches matchCategories when any supplied category is listed", async () => {
    forcePreview();
    const rule = { matchCategories: ["node"], automerge: true };
    const { matchQuality, contexts } = await analyzePackageRules(
      [rule],
      [{ categories: ["js", "node"] }, { categories: ["python"] }],
    );
    expect(matchQuality).toBe("preview");
    expect(contexts[0]!.rules[0]).toStrictEqual({
      index: 0,
      rule,
      matched: true,
      matchedBy: ["matchCategories"],
      decidedBy: [],
      unevaluatable: [],
      contributedConfig: { automerge: true },
    });
    expect(contexts[1]!.rules[0]).toStrictEqual({
      index: 0,
      rule,
      matched: false,
      matchedBy: [],
      decidedBy: ["matchCategories"],
      unevaluatable: [],
    });
  });

  it("strips matcher keys from contributedConfig and toMatchedRule reports it", async () => {
    forcePreview();
    const rule = { matchPackageNames: ["lodash"], automerge: true, groupName: "lodash" };
    const { matchQuality, contexts } = await analyzePackageRules(
      [rule],
      [{ packageName: "lodash" }],
    );
    expect(matchQuality).toBe("preview");
    const analysis = contexts[0]!.rules[0]!;
    expect(analysis.contributedConfig).toStrictEqual({ automerge: true, groupName: "lodash" });
    expect(toMatchedRule(analysis)).toStrictEqual({
      index: 0,
      rule: { matchPackageNames: ["lodash"], automerge: true, groupName: "lodash" },
      matchedBy: ["matchPackageNames"],
      contributedConfig: { automerge: true, groupName: "lodash" },
    });
  });
});

describe("toMatchedRule", () => {
  it("omits contributedConfig entirely when the analysis has none", () => {
    const analysis: RuleAnalysis = {
      index: 2,
      rule: { matchManagers: ["npm"] },
      matched: false,
      matchedBy: ["matchManagers"],
      decidedBy: [],
      unevaluatable: [],
    };
    // toStrictEqual: a `contributedConfig: undefined` key would fail this.
    expect(toMatchedRule(analysis)).toStrictEqual({
      index: 2,
      rule: { matchManagers: ["npm"] },
      matchedBy: ["matchManagers"],
    });
  });
});

describe("resolvePackageRules", () => {
  it("keeps only object rules and reports unexpanded presets (offline)", async () => {
    const { packageRules, warnings } = await resolvePackageRules(
      {
        extends: ["github>acme/presets"],
        packageRules: [
          { matchPackageNames: ["a"], automerge: true },
          "junk",
          null,
        ] as unknown[],
      },
      { fetchExternal: false },
    );
    expect(packageRules).toEqual([{ matchPackageNames: ["a"], automerge: true }]);
    expect(warnings).toEqual([
      "1 preset(s) could not be expanded, so preset-provided packageRules may be missing: github>acme/presets. See resolve_config for details.",
    ]);
  });
});

describe("analyzePackageRules — rules with an unexpanded nested extends", () => {
  const rules = [
    { matchPackageNames: ["left-pad"], automerge: true },
    { extends: ["github>acme/presets:apollo"], groupName: "Apollo" },
    { matchManagers: ["npm"], addLabels: ["npm"] },
  ];

  it("never matches them, keeps them out of the merged config and downgrades matchQuality", async () => {
    const analysis = await analyzePackageRules(rules, [
      { manager: "npm", depName: "left-pad", packageName: "left-pad" },
    ]);
    expect(analysis.matchQuality).toBe("preview");
    const ctx = analysis.contexts[0]!;
    expect(ctx.rules.map((r) => [r.index, r.matched])).toEqual([
      [0, true],
      [1, false],
      [2, true],
    ]);
    expect(ctx.rules[1]!.unevaluatable).toEqual([
      { matcher: "extends", requiredFields: [], reason: "unexpanded-nested-extends" },
    ]);
    expect(ctx.mergedConfig.groupName).toBeUndefined();
    expect(ctx.mergedConfig.addLabels).toEqual(["npm"]);
    expect(analysis.warnings.some((w) => w.includes("nested `extends`"))).toBe(true);
  });

  it("does the same on the preview fallback", async () => {
    vi.stubEnv("RENOVATE_MCP_PACKAGE_RULES_WORKER_ENTRY", "/nonexistent/worker.js");
    try {
      const analysis = await analyzePackageRules(rules, [{ manager: "npm", packageName: "left-pad" }]);
      expect(analysis.matchQuality).toBe("preview");
      expect(analysis.contexts[0]!.rules.map((r) => r.matched)).toEqual([true, false, true]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("resolvePackageRules — nested extends", () => {
  it("expands a packageRules[].extends so the preset's matchers apply", async () => {
    const { packageRules, warnings } = await resolvePackageRules(
      { packageRules: [{ extends: ["packages:apollographql"], groupName: "Apollo GraphQL packages" }] },
      {},
    );
    expect(packageRules).toEqual([
      { matchSourceUrls: ["https://github.com/apollographql/**"], groupName: "Apollo GraphQL packages" },
    ]);
    expect(warnings).toEqual([]);
  });

  it("collapses unexpanded-template warnings into one line", async () => {
    const { warnings } = await resolvePackageRules({ extends: ["config:recommended"] }, {});
    const templated = warnings.filter((w) => w.includes("templates other than {{argN}}"));
    expect(templated).toHaveLength(1);
    expect(warnings.some((w) => w.includes("Preset uses template"))).toBe(false);
  });
});
