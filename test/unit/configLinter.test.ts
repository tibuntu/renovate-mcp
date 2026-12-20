import { afterEach, describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  LINT_RULE_IDS,
  lintConfig,
  lintConfigWithRenovate,
  type LintFinding,
} from "../../src/lib/configLinter.js";

describe("lint_config description", () => {
  it("states the real number of rules", () => {
    const src = readFileSync(new URL("../../src/tools/lintConfig.ts", import.meta.url), "utf8");
    const claimed = Number(/— (\d+) rules,/.exec(src)?.[1]);
    expect(claimed).toBe(LINT_RULE_IDS.length);
  });
});

describe("lintConfig", () => {
  it("returns no findings for a clean config", () => {
    const findings = lintConfig({
      extends: ["config:recommended"],
      packageRules: [
        {
          matchPackageNames: ["lodash", "typescript"],
          matchDepNames: ["/^@acme\\//"],
          groupName: "deps",
        },
      ],
    });
    expect(findings).toEqual([]);
  });

  describe("dead-regex-missing-slash", () => {
    const RULE = "dead-regex-missing-slash";

    it("accepts a case-insensitive '/…/i' regex", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["/^@Angular\\//i"], groupName: "angular" }],
      });
      expect(findings).toEqual([]);
    });

    it("flags leading '/' with no trailing '/'", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["/devops\\/pipelines\\/.+"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        path: "packageRules[0].matchPackageNames[0]",
        value: "/devops\\/pipelines\\/.+",
      });
    });

    it("flags trailing '/' with no leading '/'", () => {
      const findings = lintConfig({
        packageRules: [{ matchDepNames: ["foo.+/"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[0].matchDepNames[0]");
    });

    it("accepts a well-formed '/.../' regex", () => {
      const findings = lintConfig({
        packageRules: [{ matchSourceUrls: ["/^https:\\/\\/github\\.com\\//"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("accepts negated regex '!/.../'", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["!/^@internal\\//"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("flags negated pattern with missing trailing slash '!/foo'", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["!/foo"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
    });

    it("does not flag a single '/' (too short to be a malformed regex)", () => {
      const findings = lintConfig({
        packageRules: [{ matchSourceUrls: ["/"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });
  });

  describe("unwrapped-regex", () => {
    const RULE = "unwrapped-regex";

    it("flags an unwrapped regex with '.+' quantifier", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["foo.+"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("/foo.+/");
    });

    it("flags escape sequences like \\d", () => {
      const findings = lintConfig({
        packageRules: [{ matchCurrentVersion: ["1\\.\\d+"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
    });

    it("flags non-capturing groups", () => {
      const findings = lintConfig({
        packageRules: [{ matchDepNames: ["(?:foo|bar)"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
    });

    it("does not flag benign strings that contain a '.'", () => {
      const findings = lintConfig({
        packageRules: [
          {
            matchPackageNames: ["lodash.merge", "@types/node", "acme.inc/lib"],
          },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag semver ranges on matchCurrentVersion", () => {
      const findings = lintConfig({
        packageRules: [
          { matchCurrentVersion: ["^1.0.0", ">=2.0.0", "<3.0.0", "1.2.3"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it.each(["foo[0-9]+", "v[0-9]{2}", "x[a-z]{1,3}"])("flags bracket-plus-quantifier %s", (v) => {
      const findings = lintConfig({ packageRules: [{ matchPackageNames: [v] }] }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toHaveLength(1);
    });

    it.each(["@scope/[ab]*", "[ab]?", "pkg-[ab]+(x)", "[ab]{c,d}"])(
      "does not flag glob or extglob bracket syntax %s",
      (v) => {
        const findings = lintConfig({ packageRules: [{ matchPackageNames: [v] }] }).filter(
          (f) => f.ruleId === RULE,
        );
        expect(findings).toEqual([]);
      },
    );

    it("does not flag a Maven-style version range", () => {
      const findings = lintConfig({ packageRules: [{ matchCurrentVersion: "[1.0,2.0]" }] }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });
  });

  describe("matchManagers-unknown-name", () => {
    const RULE = "matchManagers-unknown-name";

    it("does not flag known manager names on matchManagers", () => {
      const findings = lintConfig({
        packageRules: [
          {
            matchManagers: ["npm", "gomod", "docker-compose", "regex"],
          },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag the 'custom.<name>' prefix form", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: ["custom.regex", "custom.jsonata"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag regex, glob or negated entries (Renovate matches those as patterns)", () => {
      const findings = lintConfig({
        packageRules: [
          { matchManagers: ["/^custom\\./", "/DOCKER/i", "docker-*", "!npm", "!/^go/"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("flags an unknown name behind the '!' negation prefix", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: ["!nmp"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({ value: "!nmp", suggestion: "npm" });
    });

    it("flags an unknown name and suggests the closest match", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: ["nmp"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        path: "packageRules[0].matchManagers[0]",
        value: "nmp",
      });
      expect(findings[0]!.message).toContain("'npm'");
    });

    it("flags a typo with an underscore variant", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: ["docker_compose"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("'docker-compose'");
    });

    it("mirrors the rule on excludeManagers", () => {
      const findings = lintConfig({
        packageRules: [
          {
            matchPackageNames: ["*"],
            excludeManagers: ["gommod"],
          },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        path: "packageRules[0].excludeManagers[0]",
        value: "gommod",
      });
      expect(findings[0]!.message).toContain("'gomod'");
    });

    it("omits the suggestion hint when nothing is close enough", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: ["totally-made-up-thing"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).not.toContain("Did you mean");
    });

    it("handles a string value (not array) on matchManagers", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: "npmm" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[0].matchManagers");
    });
  });

  describe("path reporting", () => {
    it("reports nested paths correctly", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["ok"] },
          { matchPackageNames: ["ok", "/bad"] },
        ],
      }).filter((f) => f.ruleId === "dead-regex-missing-slash");
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[1].matchPackageNames[1]");
    });

    it("reports top-level regex fields", () => {
      const findings = lintConfig({ matchPackageNames: ["/bad"] });
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("matchPackageNames[0]");
    });

    it("handles a string value (not array) on a regex-aware field", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: "/bad" }],
      }).filter((f) => f.ruleId === "dead-regex-missing-slash");
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[0].matchPackageNames");
    });
  });

  it("is robust to non-object inputs", () => {
    expect(lintConfig(null)).toEqual([]);
    expect(lintConfig("string")).toEqual([]);
    expect(lintConfig(42)).toEqual([]);
  });

  describe("deprecated-key rule", () => {
    it("flags a top-level deprecated key with the rename embedded in the message", () => {
      const findings = lintConfig({ masterIssue: true });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "deprecated-key",
        path: "masterIssue",
        value: "masterIssue",
      });
      expect(findings[0]!.message).toContain("dependencyDashboard");
      expect(findings[0]!.message).toContain("migrate_config");
    });

    it("flags a flat Dependency Dashboard option with its dependencyDashboard.<field> target", () => {
      const findings = lintConfig({ dependencyDashboardTitle: "Deps" });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: "deprecated-key",
        path: "dependencyDashboardTitle",
        suggestion: "dependencyDashboard.title",
      });
      expect(findings[0]!.message).toContain("moves it to 'dependencyDashboard.title'");
    });

    it("follows a rename chain to the final key (masterIssueTitle → dependencyDashboard.title)", () => {
      const findings = lintConfig({ masterIssueTitle: "Deps" });
      expect(findings).toHaveLength(1);
      expect(findings[0]!.suggestion).toBe("dependencyDashboard.title");
    });

    it.each([true, false, "true", "false"])(
      "flags a non-object dependencyDashboard (%j)",
      (value) => {
        const findings = lintConfig({ dependencyDashboard: value });
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
          ruleId: "deprecated-key",
          path: "dependencyDashboard",
          suggestion: "dependencyDashboard.enabled",
        });
        expect(findings[0]!.message).toContain(`"enabled": ${value === true || value === "true"}`);
      },
    );

    it("flags a deprecated key inside packageRules[]", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["lodash"], versionScheme: "semver" }],
      });
      const dep = findings.filter((f) => f.ruleId === "deprecated-key");
      expect(dep).toHaveLength(1);
      expect(dep[0]).toMatchObject({
        ruleId: "deprecated-key",
        path: "packageRules[0].versionScheme",
        value: "versionScheme",
      });
      expect(dep[0]!.message).toContain("versioning");
    });

    it("flags a deprecated key inside hostRules[]", () => {
      const findings = lintConfig({
        hostRules: [{ masterIssue: true }],
      });
      const dep = findings.filter((f) => f.ruleId === "deprecated-key");
      expect(dep).toHaveLength(1);
      expect(dep[0]!.path).toBe("hostRules[0].masterIssue");
    });

    it("flags a deprecated key inside customManagers[]", () => {
      const findings = lintConfig({
        customManagers: [{ masterIssue: true }],
      });
      const dep = findings.filter((f) => f.ruleId === "deprecated-key");
      expect(dep).toHaveLength(1);
      expect(dep[0]!.path).toBe("customManagers[0].masterIssue");
    });

    it("does not flag a deprecated-key name nested inside a non-container object", () => {
      const findings = lintConfig({ someUserKey: { masterIssue: true } });
      expect(findings.filter((f) => f.ruleId === "deprecated-key")).toEqual([]);
    });

    it("does not crash on a malformed container entry", () => {
      const findings = lintConfig({ packageRules: ["a string element"] });
      expect(findings.filter((f) => f.ruleId === "deprecated-key")).toEqual([]);
    });

    it("returns no findings for a config with only modern keys", () => {
      const findings = lintConfig({
        extends: ["config:recommended"],
        dependencyDashboard: { enabled: true },
        packageRules: [{ matchPackageNames: ["lodash"], versioning: "semver" }],
      });
      expect(findings.filter((f) => f.ruleId === "deprecated-key")).toEqual([]);
    });

    it("emits one finding per occurrence when multiple deprecated keys are present", () => {
      const findings = lintConfig({
        masterIssue: true,
        packageRules: [{ versionScheme: "semver" }],
      });
      const dep = findings.filter((f) => f.ruleId === "deprecated-key");
      expect(dep).toHaveLength(2);
      const paths = dep.map((f) => f.path).sort();
      expect(paths).toEqual(["masterIssue", "packageRules[0].versionScheme"]);
    });

    it("flags keys handled by Renovate's deprecated custom migrations (fileMatch) without a rename", () => {
      const findings = lintConfig({
        customManagers: [
          { customType: "regex", fileMatch: ["^Dockerfile$"], matchStrings: ["x"] },
        ],
      });
      const dep = findings.filter((f) => f.ruleId === "deprecated-key");
      expect(dep).toHaveLength(1);
      expect(dep[0]).toMatchObject({
        path: "customManagers[0].fileMatch",
        value: "fileMatch",
        severity: "warn",
        message:
          "Key 'fileMatch' is deprecated; Renovate migrates it automatically — run migrate_config to see the replacement.",
      });
      expect(dep[0]!.suggestion).toBeUndefined();
    });

    it("flags stabilityDays (a value-coercion custom migration) at the top level", () => {
      const findings = lintConfig({ stabilityDays: 3 });
      const dep = findings.filter((f) => f.ruleId === "deprecated-key");
      expect(dep).toHaveLength(1);
      expect(dep[0]!.path).toBe("stabilityDays");
      expect(dep[0]!.message).toContain("migrate_config");
    });

    it("does not flag managerFilePatterns", () => {
      const findings = lintConfig({
        customManagers: [
          { customType: "regex", managerFilePatterns: ["**/Dockerfile"], matchStrings: ["x"] },
        ],
      });
      expect(findings.filter((f) => f.ruleId === "deprecated-key")).toEqual([]);
    });
  });

  describe("severity backfill", () => {
    it("dead-regex-missing-slash is severity 'error'", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["/devops\\/pipelines\\/.+"] }],
      }).filter((f) => f.ruleId === "dead-regex-missing-slash");
      expect(findings[0]!.severity).toBe("error");
    });

    it("unwrapped-regex is severity 'warn'", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["foo.+"] }],
      }).filter((f) => f.ruleId === "unwrapped-regex");
      expect(findings[0]!.severity).toBe("warn");
    });

    it("matchManagers-unknown-name is severity 'error'", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: ["nmp"] }],
      }).filter((f) => f.ruleId === "matchManagers-unknown-name");
      expect(findings[0]!.severity).toBe("error");
    });

    it("deprecated-key is severity 'warn'", () => {
      const findings = lintConfig({ masterIssue: true });
      expect(findings[0]!.severity).toBe("warn");
    });

    it("matchManagers-unknown-name populates suggestion when a close match exists", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: ["nmp"] }],
      }).filter((f) => f.ruleId === "matchManagers-unknown-name");
      expect(findings[0]!.suggestion).toBe("npm");
    });

    it("matchManagers-unknown-name omits suggestion when nothing is close enough", () => {
      const findings = lintConfig({
        packageRules: [{ matchManagers: ["totally-made-up-thing"] }],
      }).filter((f) => f.ruleId === "matchManagers-unknown-name");
      expect(findings[0]!.suggestion).toBeUndefined();
    });

    it("deprecated-key populates suggestion with the migrated key name", () => {
      const findings = lintConfig({ masterIssue: true });
      expect(findings[0]!.suggestion).toBe("dependencyDashboard");
    });
  });

  describe("empty-extends", () => {
    const RULE = "empty-extends";

    it("flags root extends:[] with severity warn", () => {
      const findings = lintConfig({ extends: [] }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "extends",
        value: "[]",
      });
      expect(findings[0]!.suggestion).toBeUndefined();
    });

    it("does not flag root extends with at least one entry", () => {
      const findings = lintConfig({ extends: ["config:recommended"] }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not flag a config with no extends key", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["lodash"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("flags packageRules[0].extends:[]", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["lodash"], extends: [] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "packageRules[0].extends",
        value: "[]",
      });
    });

    it("emits two findings for root + packageRules[1] empty extends", () => {
      const findings = lintConfig({
        extends: [],
        packageRules: [
          { matchPackageNames: ["a"] },
          { matchPackageNames: ["b"], extends: [] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(2);
      const paths = findings.map((f) => f.path).sort();
      expect(paths).toEqual(["extends", "packageRules[1].extends"]);
    });

    it("does not flag extends when it is a string (not an array)", () => {
      const findings = lintConfig({ extends: "config:recommended" }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not flag extends:[''] (non-empty array of one empty string)", () => {
      const findings = lintConfig({ extends: [""] }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("is robust to non-object inputs", () => {
      expect(lintConfig(null)).toEqual([]);
      expect(lintConfig("string")).toEqual([]);
      expect(lintConfig(42)).toEqual([]);
    });
  });

  describe("automerge-without-automerge-type", () => {
    const RULE = "automerge-without-automerge-type";

    it("flags root automerge:true without automergeType", () => {
      const findings = lintConfig({ automerge: true }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "automerge",
        value: "true",
        suggestion: 'automergeType: "pr"',
      });
    });

    it("does not flag root automerge:true when automergeType is set", () => {
      const findings = lintConfig({
        automerge: true,
        automergeType: "pr",
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("flags packageRules[N].automerge:true without automergeType", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], automerge: true },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "packageRules[0].automerge",
      });
    });

    it("does not flag a packageRules entry where automergeType is set", () => {
      const findings = lintConfig({
        packageRules: [
          { automerge: true, automergeType: "branch" },
          { automerge: true, automergeType: "pr" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("emits findings for both root and packageRules in the same pass", () => {
      const findings = lintConfig({
        automerge: true,
        packageRules: [
          { matchPackageNames: ["a"] },
          { matchPackageNames: ["b"], automerge: true, automergeType: "pr" },
          { matchPackageNames: ["c"], automerge: true },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(2);
      const paths = findings.map((f) => f.path).sort();
      expect(paths).toEqual(["automerge", "packageRules[2].automerge"]);
    });

    it("does not flag automerge:false", () => {
      const findings = lintConfig({ automerge: false }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not flag automerge:true inside customManagers[]", () => {
      const findings = lintConfig({
        customManagers: [{ automerge: true }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag automerge:true inside an arbitrary user key", () => {
      const findings = lintConfig({
        someUserKey: { automerge: true },
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });
  });

  describe("M3 false positives", () => {
    const actionFinds = (rule: unknown) =>
      lintConfig({ packageRules: [rule] }).filter((f) => f.ruleId === "package-rule-without-action");
    const regexFinds = (rule: unknown) =>
      lintConfig({ packageRules: [rule] }).filter((f) => f.ruleId === "unwrapped-regex");

    it.each([
      { matchPackageNames: ["a"], major: { enabled: false } },
      { matchPackageNames: ["a"], abandonmentThreshold: "1 year" },
      { matchPackageNames: ["a"], ignoreTests: true },
    ])("counts any non-selector key as an action: %j", (rule) => {
      expect(actionFinds(rule)).toEqual([]);
    });

    it("still flags a description-only rule", () => {
      expect(actionFinds({ matchPackageNames: ["a"], description: "x" })).toHaveLength(1);
    });

    it("does not flag a version-range bracket or glob class", () => {
      expect(regexFinds({ matchCurrentVersion: "[1.0,2.0]", enabled: false })).toEqual([]);
      expect(regexFinds({ matchPackageNames: ["@scope/[ab]*"], enabled: false })).toEqual([]);
    });

    it("still flags a regex-looking value, with glob wording", () => {
      const f = regexFinds({ matchPackageNames: ["^foo\\d+$"], enabled: false });
      expect(f).toHaveLength(1);
      expect(f[0]!.message).toContain("glob");
      expect(f[0]!.message).not.toContain("exact-match string");
    });

    it("the repo's own renovate.json has no package-rule-without-action finding", () => {
      const cfg = JSON.parse(readFileSync(new URL("../../renovate.json", import.meta.url), "utf8"));
      expect(lintConfig(cfg).filter((f) => f.ruleId === "package-rule-without-action")).toEqual([]);
    });
  });

  describe("package-rule-without-action", () => {
    const RULE = "package-rule-without-action";

    it("flags a bare-selector entry (matchPackageNames only)", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["lodash"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "packageRules[0]",
        value: "matchPackageNames",
      });
      expect(findings[0]!.message).toMatch(/enabled|groupName|automerge|addLabels/);
      expect(findings[0]!.suggestion).toBeUndefined();
    });

    it("does not fire when selector is paired with groupName (action)", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], groupName: "deps" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not fire when selector is paired with enabled:false (action)", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], enabled: false },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not fire when selector is paired with postUpgradeTasks (regression: was a false positive)", () => {
      const findings = lintConfig({
        packageRules: [
          {
            matchPackageNames: ["renovate"],
            postUpgradeTasks: {
              commands: ["npm ci"],
              fileFilters: ["src/data/*.ts"],
              executionMode: "branch",
            },
          },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("fires when entry has only selectors plus description (description is metadata, not an action)", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], description: "just metadata" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[0]");
    });

    it("fires when entry has matchUpdateTypes only (matchUpdateTypes is a selector, not an action)", () => {
      const findings = lintConfig({
        packageRules: [
          { matchDepNames: ["foo"], matchUpdateTypes: ["minor"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[0]");
      // value preview should mention both selector keys
      expect(findings[0]!.value).toContain("matchDepNames");
      expect(findings[0]!.value).toContain("matchUpdateTypes");
    });

    it("does not fire on a global-defaults entry (action only, zero selectors)", () => {
      const findings = lintConfig({
        packageRules: [{ groupName: "deps" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("emits one finding per offending entry, leaving good entries alone", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["a"] }, // bare selector — fires
          { matchPackageNames: ["b"], groupName: "g" }, // OK
          { matchDepNames: ["c"] }, // bare selector — fires
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(2);
      const paths = findings.map((f) => f.path).sort();
      expect(paths).toEqual(["packageRules[0]", "packageRules[2]"]);
    });

    it("is robust to malformed packageRules entries", () => {
      expect(() =>
        lintConfig({
          packageRules: ["a string", null, 42, { matchPackageNames: ["x"] }],
        }),
      ).not.toThrow();
      const findings = lintConfig({
        packageRules: ["a string", null, 42, { matchPackageNames: ["x"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[3]");
    });

    it("does not fire when packageRules is absent", () => {
      const findings = lintConfig({ extends: ["config:recommended"] }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("treats paths/excludePaths as selectors (not actions)", () => {
      const findings = lintConfig({
        packageRules: [{ paths: ["packages/foo/**"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[0]");
    });
  });

  describe("invalid-schedule", () => {
    const RULE = "invalid-schedule";

    // Every value in Renovate's `schedule.preset.js` — these MUST all be
    // accepted as valid (regression coverage). Snapshotted inline so the test
    // is independent of the `renovate` install.
    const RENOVATE_PRESET_SCHEDULES = [
      "* 0-3 * * *",
      "* 0-3 * * 1",
      "* 0-3 1 * *",
      "* 0-4,22-23 * * 1-5",
      "* * * * 0,6",
      "* 8-17 * * 1-5",
      "* * 1 */3 *",
      "* * * * 1-5",
      "* * 1 */12 *",
    ];

    it("does not fire on plausibly-later-text 'every monday at lunchtime'", () => {
      const findings = lintConfig({
        schedule: "every monday at lunchtime",
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("flags an obvious garbage string", () => {
      const findings = lintConfig({ schedule: "potato" }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "error",
        path: "schedule",
        value: "potato",
      });
      expect(findings[0]!.suggestion).toBeUndefined();
    });

    it("flags only the offending entry in a mixed array", () => {
      const findings = lintConfig({
        schedule: ["before 5am", "asdfqwer"],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("schedule[1]");
      expect(findings[0]!.value).toBe("asdfqwer");
    });

    it("flags a schedule inside packageRules[]", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], schedule: "qwerty" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[0].schedule");
    });

    it("does not fire on 'at any time'", () => {
      const findings = lintConfig({ schedule: "at any time" }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not fire on empty string", () => {
      const findings = lintConfig({ schedule: "" }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not fire on 'every weekend'", () => {
      const findings = lintConfig({ schedule: "every weekend" }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not fire on 'before 5am every weekday'", () => {
      const findings = lintConfig({
        schedule: "before 5am every weekday",
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not fire on 'every month' (literal mapping)", () => {
      const findings = lintConfig({ schedule: "every month" }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not fire on 'monthly' (literal mapping)", () => {
      const findings = lintConfig({ schedule: "monthly" }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it.each(RENOVATE_PRESET_SCHEDULES)(
      "accepts the Renovate preset schedule %j",
      (value) => {
        const findings = lintConfig({ schedule: value }).filter(
          (f) => f.ruleId === RULE,
        );
        expect(findings).toEqual([]);
      },
    );

    it("flags cron with a non-'*' minutes field (Renovate itself rejects this)", () => {
      const findings = lintConfig({ schedule: "5 0-3 * * *" }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toHaveLength(1);
      expect(findings[0]!.value).toBe("5 0-3 * * *");
    });

    it("is robust to non-string schedule values", () => {
      expect(
        lintConfig({ schedule: 42 }).filter((f) => f.ruleId === RULE),
      ).toEqual([]);
      expect(
        lintConfig({ schedule: { foo: "bar" } }).filter(
          (f) => f.ruleId === RULE,
        ),
      ).toEqual([]);
      expect(
        lintConfig({ schedule: null }).filter((f) => f.ruleId === RULE),
      ).toEqual([]);
    });
  });

  describe("contradictory-disabled-with-package-rules", () => {
    const RULE = "contradictory-disabled-with-package-rules";

    it("flags root enabled:false with a single packageRule enabled:true", () => {
      const findings = lintConfig({
        enabled: false,
        packageRules: [{ matchPackageNames: ["lodash"], enabled: true }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "error",
        path: "packageRules[0].enabled",
        value: "true",
      });
      expect(findings[0]!.message).toContain("packageRules[0].enabled: true");
      expect(findings[0]!.suggestion).toBeDefined();
    });

    it("emits one finding per offending packageRules entry", () => {
      const findings = lintConfig({
        enabled: false,
        packageRules: [
          { matchPackageNames: ["a"], enabled: true },
          { matchPackageNames: ["b"], enabled: true },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(2);
      const paths = findings.map((f) => f.path).sort();
      expect(paths).toEqual([
        "packageRules[0].enabled",
        "packageRules[1].enabled",
      ]);
    });

    it("does not fire when packageRule has enabled:false (consistent intent)", () => {
      const findings = lintConfig({
        enabled: false,
        packageRules: [{ matchPackageNames: ["lodash"], enabled: false }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not fire when root enabled is true even if packageRule enabled is true", () => {
      const findings = lintConfig({
        enabled: true,
        packageRules: [{ matchPackageNames: ["lodash"], enabled: true }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not fire when root enabled is absent", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["lodash"], enabled: true }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not fire when packageRules is absent", () => {
      const findings = lintConfig({ enabled: false }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not fire when root enabled is the string 'false' (type mismatch out of scope)", () => {
      const findings = lintConfig({
        enabled: "false",
        packageRules: [{ enabled: true }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("is robust to malformed packageRules entries", () => {
      const findings = lintConfig({
        enabled: false,
        packageRules: ["a string", null, 42, { enabled: true }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[3].enabled");
    });
  });

  describe("automerge-includes-major", () => {
    const RULE = "automerge-includes-major";

    it("flags automerge:true with matchUpdateTypes absent", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], automerge: true },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "packageRules[0].automerge",
      });
      expect(findings[0]!.suggestion).toContain("matchUpdateTypes");
    });

    it("flags automerge:true with matchUpdateTypes including 'major'", () => {
      const findings = lintConfig({
        packageRules: [
          {
            matchPackageNames: ["lodash"],
            automerge: true,
            matchUpdateTypes: ["minor", "major"],
          },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[0].automerge");
    });

    it("does not flag automerge:true with matchUpdateTypes excluding 'major'", () => {
      const findings = lintConfig({
        packageRules: [
          {
            matchPackageNames: ["lodash"],
            automerge: true,
            matchUpdateTypes: ["minor", "patch"],
          },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag top-level automerge:true", () => {
      const findings = lintConfig({ automerge: true }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });

    it("does not flag automerge:false", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["lodash"], automerge: false }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("suppresses an entry followed by a later guard pairing matchUpdateTypes:['major'] with automerge:false", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], automerge: true },
          { matchUpdateTypes: ["major"], automerge: false },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not suppress an entry that comes after the guard", () => {
      const findings = lintConfig({
        packageRules: [
          { matchUpdateTypes: ["major"], automerge: false },
          { matchPackageNames: ["lodash"], automerge: true },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings.map((f) => f.path)).toEqual(["packageRules[1].automerge"]);
    });

    it("suppresses only the entries before the last guard", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["a"], automerge: true },
          { matchUpdateTypes: ["major"], automerge: false },
          { matchPackageNames: ["b"], automerge: true },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings.map((f) => f.path)).toEqual(["packageRules[2].automerge"]);
    });

    it("lets the last of several guards protect the entries before it", () => {
      const findings = lintConfig({
        packageRules: [
          { matchUpdateTypes: ["major"], automerge: false },
          { matchPackageNames: ["a"], automerge: true },
          { matchUpdateTypes: ["major"], automerge: false },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("keeps the real entry index when malformed entries sit between guard and offender", () => {
      const findings = lintConfig({
        packageRules: [
          { matchUpdateTypes: ["major"], automerge: false },
          null,
          { matchPackageNames: ["lodash"], automerge: true },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings.map((f) => f.path)).toEqual(["packageRules[2].automerge"]);
    });

    it("does not suppress when the guard entry lacks automerge:false", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], automerge: true },
          { matchUpdateTypes: ["major"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
    });

    it("emits one finding per offending entry when no guard is present", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["a"], automerge: true },
          { matchPackageNames: ["b"], automerge: true, matchUpdateTypes: ["patch"] },
          { matchPackageNames: ["c"], automerge: true, matchUpdateTypes: ["major"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(2);
      const paths = findings.map((f) => f.path).sort();
      expect(paths).toEqual(["packageRules[0].automerge", "packageRules[2].automerge"]);
    });

    it("is robust to malformed packageRules entries", () => {
      expect(() =>
        lintConfig({
          packageRules: ["a string", null, 42, { automerge: true }],
        }),
      ).not.toThrow();
    });
  });

  describe("duplicate-package-rule-matchers", () => {
    const RULE = "duplicate-package-rule-matchers";

    it("flags a later entry with the same selector as an earlier one", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], groupName: "a" },
          { matchPackageNames: ["lodash"], automerge: true },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "packageRules[1]",
      });
      expect(findings[0]!.message).toContain("packageRules[0]");
      expect(findings[0]!.message).toContain("packageRules[1]");
      expect(findings[0]!.suggestion).toBeDefined();
    });

    it("ignores array order when comparing selector values", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["a", "b"], groupName: "x" },
          { matchPackageNames: ["b", "a"], groupName: "y" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
    });

    it("does not flag entries with different selector values", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], groupName: "a" },
          { matchPackageNames: ["typescript"], groupName: "b" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag entries with different selector key sets", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], groupName: "a" },
          { matchDepNames: ["lodash"], groupName: "b" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag entries with no selector keys at all", () => {
      const findings = lintConfig({
        packageRules: [{ groupName: "a" }, { groupName: "b" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("fires once per duplicate pair among three identical entries", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["lodash"], groupName: "a" },
          { matchPackageNames: ["lodash"], groupName: "b" },
          { matchPackageNames: ["lodash"], groupName: "c" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(3);
      const paths = findings.map((f) => f.path).sort();
      expect(paths).toEqual(["packageRules[1]", "packageRules[2]", "packageRules[2]"]);
    });

    it("is robust to malformed packageRules entries", () => {
      expect(() =>
        lintConfig({
          packageRules: [
            "a string",
            null,
            42,
            { matchPackageNames: ["x"] },
            { matchPackageNames: ["x"] },
          ],
        }),
      ).not.toThrow();
      const findings = lintConfig({
        packageRules: [
          "a string",
          null,
          42,
          { matchPackageNames: ["x"] },
          { matchPackageNames: ["x"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("packageRules[4]");
    });
  });

  describe("host-rule-inline-secret", () => {
    const RULE = "host-rule-inline-secret";

    it("flags a plain-string token", () => {
      const findings = lintConfig({
        hostRules: [{ matchHost: "example.com", token: "sk-abc123" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "hostRules[0].token",
      });
      expect(findings[0]!.suggestion).toContain("encrypted");
    });

    it("flags a plain-string password", () => {
      const findings = lintConfig({
        hostRules: [{ matchHost: "example.com", password: "hunter2" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("hostRules[0].password");
    });

    it("never echoes the secret value in the finding", () => {
      const findings = lintConfig({
        hostRules: [{ token: "super-secret-value" }],
      }).filter((f) => f.ruleId === RULE);
      expect(JSON.stringify(findings)).not.toContain("super-secret-value");
    });

    it("does not flag a templated token", () => {
      const findings = lintConfig({
        hostRules: [{ token: "{{ secrets.NPM_TOKEN }}" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag a token inside the encrypted sub-object", () => {
      const findings = lintConfig({
        hostRules: [{ matchHost: "example.com", encrypted: { token: "abc123" } }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag an empty-string token", () => {
      const findings = lintConfig({
        hostRules: [{ token: "" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag a non-string token", () => {
      const findings = lintConfig({
        hostRules: [{ token: 12345 }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("emits one finding per secret field on the same entry", () => {
      const findings = lintConfig({
        hostRules: [{ token: "abc123", password: "hunter2" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(2);
    });

    it("is robust to malformed hostRules entries", () => {
      expect(() =>
        lintConfig({
          hostRules: ["a string", null, 42, { token: "abc123" }],
        }),
      ).not.toThrow();
      const findings = lintConfig({
        hostRules: ["a string", null, 42, { token: "abc123" }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.path).toBe("hostRules[3].token");
    });

    it("does not fire when hostRules is absent", () => {
      const findings = lintConfig({ extends: ["config:recommended"] }).filter(
        (f) => f.ruleId === RULE,
      );
      expect(findings).toEqual([]);
    });
  });

  describe("matchDatasources-unknown-name", () => {
    const RULE = "matchDatasources-unknown-name";

    it("does not flag known datasource ids", () => {
      const findings = lintConfig({
        packageRules: [
          { matchDatasources: ["npm", "docker", "github-releases"], enabled: false },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("accepts any 'custom.<name>' entry", () => {
      const findings = lintConfig({
        packageRules: [{ matchDatasources: ["custom.foo"], enabled: false }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not flag regex, glob or negated-known entries", () => {
      const findings = lintConfig({
        packageRules: [
          {
            matchDatasources: ["/^github-/", "/DOCKER/i", "git*", "!npm", "!/^go/"],
            enabled: false,
          },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("flags an unknown id with a did-you-mean suggestion", () => {
      const findings = lintConfig({
        packageRules: [{ matchDatasources: ["dokcer"], enabled: false }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "error",
        path: "packageRules[0].matchDatasources[0]",
        value: "dokcer",
        suggestion: "docker",
      });
      expect(findings[0]!.message).toContain("'docker'");
    });

    it("flags an unknown negated id", () => {
      const findings = lintConfig({
        packageRules: [{ matchDatasources: ["!nmp"], enabled: false }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]!.value).toBe("!nmp");
    });

    it("checks a literal customManagers[].datasourceTemplate", () => {
      const findings = lintConfig({
        customManagers: [
          { customType: "regex", datasourceTemplate: "github-release" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        path: "customManagers[0].datasourceTemplate",
        value: "github-release",
      });
    });

    it("flags a glob-looking datasourceTemplate (a literal id is never a pattern)", () => {
      const findings = lintConfig({
        customManagers: [{ customType: "regex", datasourceTemplate: "github-rel*" }],
      }).filter((f) => f.ruleId === "matchDatasources-unknown-name");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        path: "customManagers[0].datasourceTemplate",
        value: "github-rel*",
      });
    });

    it("skips a templated datasourceTemplate and accepts a known literal one", () => {
      const findings = lintConfig({
        customManagers: [
          { customType: "regex", datasourceTemplate: "{{datasource}}" },
          { customType: "regex", datasourceTemplate: "github-releases" },
          { customType: "regex", datasourceTemplate: "custom.mine" },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });
  });

  describe("release-age-without-timestamp", () => {
    const RULE = "release-age-without-timestamp";
    const lint = (config: unknown) =>
      lintConfig(config).filter((f) => f.ruleId === RULE);
    const rule = (extra: Record<string, unknown> = {}) => ({
      matchDatasources: ["git-tags"],
      minimumReleaseAge: "3 days",
      ...extra,
    });

    it("warns on a datasource that reports no release timestamp", () => {
      const findings = lint({ packageRules: [rule()] });
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        severity: "warn",
        path: "packageRules[0].minimumReleaseAge",
        value: "3 days",
      });
      expect(findings[0]!.message).toContain("git-tags");
      expect(findings[0]!.message).toContain("pending");
      expect(findings[0]!.message).toContain(
        "https://docs.renovatebot.com/key-concepts/minimum-release-age/",
      );
    });

    it("names every offending datasource in one finding per rule", () => {
      const findings = lint({
        packageRules: [rule({ matchDatasources: ["git-tags", "npm", "deb"] })],
      });
      expect(findings).toHaveLength(1);
      expect(findings[0]!.message).toContain("git-tags");
      expect(findings[0]!.message).toContain("deb");
      expect(findings[0]!.message).not.toContain("npm");
    });

    it("stays quiet for datasources with timestamps, partial support, or timestamp-emitting despite the flag", () => {
      for (const ds of ["npm", "docker", "terraform-provider", "python-version", "custom.mine"]) {
        expect(lint({ packageRules: [rule({ matchDatasources: [ds] })] }), ds).toEqual([]);
      }
    });

    it("ignores negations, regexes and globs (not literal ids)", () => {
      expect(
        lint({ packageRules: [rule({ matchDatasources: ["!git-tags", "/^git-/", "git*"] })] }),
      ).toEqual([]);
    });

    it("needs both minimumReleaseAge and matchDatasources", () => {
      expect(lint({ packageRules: [{ matchDatasources: ["git-tags"], automerge: true }] })).toEqual([]);
      expect(lint({ packageRules: [{ minimumReleaseAge: "3 days", automerge: true }] })).toEqual([]);
      expect(lint({ packageRules: [rule({ minimumReleaseAge: null })] })).toEqual([]);
    });

    it("is silenced by timestamp-optional on the rule or the root", () => {
      expect(
        lint({ packageRules: [rule({ minimumReleaseAgeBehaviour: "timestamp-optional" })] }),
      ).toEqual([]);
      expect(
        lint({ minimumReleaseAgeBehaviour: "timestamp-optional", packageRules: [rule()] }),
      ).toEqual([]);
    });

    it("lets the rule's own timestamp-required override a root timestamp-optional", () => {
      expect(
        lint({
          minimumReleaseAgeBehaviour: "timestamp-optional",
          packageRules: [rule({ minimumReleaseAgeBehaviour: "timestamp-required" })],
        }),
      ).toHaveLength(1);
    });

    it("reports the index of the offending rule", () => {
      const findings = lint({ packageRules: [{ matchManagers: ["npm"], automerge: true }, rule()] });
      expect(findings.map((f) => f.path)).toEqual(["packageRules[1].minimumReleaseAge"]);
    });
  });

  describe("schedule-without-timezone", () => {
    const RULE = "schedule-without-timezone";

    it("fires once for a config with two scheduled rules and no timezone", () => {
      const findings = lintConfig({
        packageRules: [
          { matchPackageNames: ["a"], schedule: ["before 5am"] },
          { matchPackageNames: ["b"], schedule: ["every weekend"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        ruleId: RULE,
        severity: "warn",
        path: "packageRules[0].schedule[0]",
        value: "before 5am",
      });
    });

    it("fires for a top-level string schedule and for lockFileMaintenance", () => {
      expect(
        lintConfig({ schedule: "before 5am" }).filter((f) => f.ruleId === RULE),
      ).toHaveLength(1);
      const nested = lintConfig({
        lockFileMaintenance: { enabled: true, schedule: ["before 4am on monday"] },
      }).filter((f) => f.ruleId === RULE);
      expect(nested).toHaveLength(1);
      expect(nested[0]!.path).toBe("lockFileMaintenance.schedule[0]");
    });

    it("does not fire when the root config sets a timezone", () => {
      const findings = lintConfig({
        timezone: "Europe/Berlin",
        schedule: ["before 5am"],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not fire for 'at any time' or empty schedules", () => {
      const findings = lintConfig({
        schedule: ["at any time"],
        packageRules: [{ matchPackageNames: ["a"], schedule: [] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });
  });

  describe("package-rule-labels-overrides", () => {
    const RULE = "package-rule-labels-overrides";

    it("fires for each packageRule setting labels when root has labels", () => {
      const findings = lintConfig({
        labels: ["dependencies"],
        packageRules: [
          { matchPackageNames: ["a"], labels: ["frontend"] },
          { matchPackageNames: ["b"], addLabels: ["backend"] },
          { matchPackageNames: ["c"], labels: ["infra"] },
        ],
      }).filter((f) => f.ruleId === RULE);
      expect(findings.map((f) => f.path)).toEqual([
        "packageRules[0].labels",
        "packageRules[2].labels",
      ]);
      expect(findings[0]).toMatchObject({ severity: "warn" });
      expect(findings[0]!.suggestion).toContain("addLabels");
    });

    it("does not fire without root labels", () => {
      const findings = lintConfig({
        packageRules: [{ matchPackageNames: ["a"], labels: ["frontend"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });

    it("does not fire when root labels is empty", () => {
      const findings = lintConfig({
        labels: [],
        packageRules: [{ matchPackageNames: ["a"], labels: ["frontend"] }],
      }).filter((f) => f.ruleId === RULE);
      expect(findings).toEqual([]);
    });
  });
});

describe("deprecated-key inside packageRules (PackageRulesMigration keys)", () => {
  const deprecated = (config: unknown) =>
    lintConfig(config).filter((f) => f.ruleId === "deprecated-key");

  it("flags renamed and folded matcher keys", () => {
    const findings = deprecated({
      packageRules: [
        { paths: ["a/**"], matchPackagePrefixes: ["@foo/"], excludePackageNames: ["bar"], enabled: false },
        { matchPackagePatterns: ["foo("], enabled: false },
      ],
    });
    expect(findings.map((f) => [f.path, f.suggestion])).toEqual([
      ["packageRules[0].paths", "matchFileNames"],
      ["packageRules[0].matchPackagePrefixes", "matchPackageNames"],
      ["packageRules[0].excludePackageNames", "matchPackageNames"],
      ["packageRules[1].matchPackagePatterns", "matchPackageNames"],
    ]);
    expect(findings[2]!.message).toContain("folds its values into 'matchPackageNames'");
    expect(findings[0]!.message).toContain("renames it to 'matchFileNames'");
  });

  it("does not flag packageRules-only keys at the top level", () => {
    expect(deprecated({ paths: ["a"] })).toEqual([]);
  });

  it("never suggests a deprecated matcher as a rename target", () => {
    const [finding] = deprecated({ excludedPackageNames: ["x"] });
    expect(finding).toBeDefined();
    expect(finding!.suggestion).toBeUndefined();
  });
});

describe("deprecated-key inside object options (DEPRECATED_NESTED_KEYS)", () => {
  const deprecated = (config: unknown) =>
    lintConfig(config).filter((f) => f.ruleId === "deprecated-key");

  it("flags a renamed toolSettings key at the top level and in packageRules", () => {
    const findings = deprecated({
      toolSettings: { pnpmMinimumReleaseAgeExcludeSecurityUpdates: true },
      packageRules: [
        { matchManagers: ["npm"], toolSettings: { pnpmMinimumReleaseAgeExcludeSecurityUpdates: false } },
      ],
    });
    expect(findings.map((f) => [f.path, f.suggestion])).toEqual([
      [
        "toolSettings.pnpmMinimumReleaseAgeExcludeSecurityUpdates",
        "minimumReleaseAgeExcludeSecurityUpdates",
      ],
      [
        "packageRules[0].toolSettings.pnpmMinimumReleaseAgeExcludeSecurityUpdates",
        "minimumReleaseAgeExcludeSecurityUpdates",
      ],
    ]);
    expect(findings[0]!.message).toContain("renames it to 'minimumReleaseAgeExcludeSecurityUpdates'");
  });

  it("does not flag the current key or the old key outside its object", () => {
    expect(
      deprecated({
        toolSettings: { minimumReleaseAgeExcludeSecurityUpdates: true },
        pnpmMinimumReleaseAgeExcludeSecurityUpdates: true,
      }),
    ).toEqual([]);
  });
});

describe("global-only-option", () => {
  const globalOnly = (config: unknown) =>
    lintConfig(config).filter((f) => f.ruleId === "global-only-option");

  it("flags global-only options at the top level and in rule entries", () => {
    const findings = globalOnly({
      allowedUnsafeExecutions: ["mavenWrapper"],
      urlReplacements: [{ matchUrlPrefix: "https://a/", replaceUrlPrefix: "https://b/" }],
      packageRules: [{ matchPackageNames: ["x"], allowedCommands: ["^echo"] }],
    });
    expect(findings.map((f) => [f.path, f.severity])).toEqual([
      ["allowedUnsafeExecutions", "warn"],
      ["urlReplacements", "warn"],
      ["packageRules[0].allowedCommands", "warn"],
    ]);
    expect(findings[0]!.message).toContain("global-only option");
    expect(findings[0]!.message).not.toContain("inherited config");
  });

  it("skips hostRules credentials like Renovate, and notes inherited-config support", () => {
    const findings = globalOnly({
      hostRules: [{ matchHost: "example.com", token: "{{ secrets.T }}", username: "u", password: "p", allowInternal: true }],
      onboardingConfig: {},
    });
    expect(findings.map((f) => f.path)).toEqual(["onboardingConfig", "hostRules[0].allowInternal"]);
    for (const f of findings) expect(f.message).toContain("inherited config");
  });

  it("does not flag repository options", () => {
    expect(
      globalOnly({ extends: ["config:recommended"], timezone: "Europe/Berlin", minimumReleaseAge: "3 days" }),
    ).toEqual([]);
  });
});

describe("lintConfigWithRenovate (worker-backed checks, ADR-0011)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const byRule = (findings: LintFinding[], ruleId: string) =>
    findings.filter((f) => f.ruleId === ruleId).map((f) => f.path);

  it("reports /…/ patterns whose body does not compile, including RE2-only rejections", async () => {
    const { findings, warnings } = await lintConfigWithRenovate({
      packageRules: [
        {
          matchPackageNames: ["/foo(/", "!/foo(/", "/(?<=a)b/", "/^ok$/i", "/^@acme\\//"],
          matchCurrentVersion: "/[/",
          enabled: false,
        },
      ],
    });
    expect(warnings).toEqual([]);
    expect(byRule(findings, "invalid-regex")).toEqual([
      "packageRules[0].matchPackageNames[0]",
      "packageRules[0].matchPackageNames[1]",
      "packageRules[0].matchPackageNames[2]",
      "packageRules[0].matchCurrentVersion",
    ]);
    const lookbehind = findings.find((f) => f.value === "/(?<=a)b/");
    expect(lookbehind?.severity).toBe("error");
    expect(lookbehind?.message).toContain("cannot compile");
  });

  it("validates schedule and automergeSchedule entries with Renovate's parser", async () => {
    const { findings } = await lintConfigWithRenovate({
      timezone: "Europe/Berlin",
      schedule: ["every blue moon", "on a whim", "at some point", "before 5am on monday", "* 0-3 * * *"],
      automergeSchedule: "every blue moon",
      packageRules: [{ matchPackageNames: ["x"], schedule: ["every weekend"] }],
    });
    expect(byRule(findings, "invalid-schedule")).toEqual([
      "schedule[0]",
      "schedule[1]",
      "schedule[2]",
      "automergeSchedule",
    ]);
    expect(findings[0]!.message).toContain('Failed to parse "every blue moon"');
  });

  it("drops a heuristic invalid-schedule finding Renovate accepts", async () => {
    // Cron `L` (last day of month) fails the heuristic's cron shape; Renovate accepts it.
    const config = { timezone: "UTC", schedule: ["* 0-3 L * *"] };
    expect(byRule(lintConfig(config), "invalid-schedule")).toEqual(["schedule[0]"]);
    const { findings } = await lintConfigWithRenovate(config);
    expect(byRule(findings, "invalid-schedule")).toEqual([]);
  });

  it("does not send 'at any time' or an empty schedule", async () => {
    vi.stubEnv("RENOVATE_MCP_LINT_WORKER_ENTRY", "/nonexistent/lintWorkerImpl.js");
    const { findings, warnings } = await lintConfigWithRenovate({ schedule: ["at any time", ""] });
    expect(findings).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("falls back to the offline result with a warning when the worker cannot run", async () => {
    vi.stubEnv("RENOVATE_MCP_LINT_WORKER_ENTRY", "/nonexistent/lintWorkerImpl.js");
    const { findings, warnings } = await lintConfigWithRenovate({
      timezone: "UTC",
      schedule: ["whenever"],
      packageRules: [{ matchPackageNames: ["/foo(/"], enabled: false }],
    });
    expect(byRule(findings, "invalid-schedule")).toEqual(["schedule[0]"]);
    expect(byRule(findings, "invalid-regex")).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("offline heuristic");
  });
});
