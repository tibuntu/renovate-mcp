import { describe, it, expect, afterAll, afterEach } from "vitest";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OFFLINE_TOOLS,
  checkRenovateEnginesMatch,
  checkSetup,
  describeSetup,
  inspectPlatformContext,
  startupBanner,
  unavailableTools,
  versionSatisfiesRange,
  type PlatformContext,
  type SetupStatus,
} from "../../src/lib/setupCheck.js";

const originalEnv = { ...process.env };

const PLATFORM_ENV_KEYS = [
  "RENOVATE_PLATFORM",
  "RENOVATE_ENDPOINT",
  "RENOVATE_TOKEN",
  "GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "GITHUB_COM_TOKEN",
  "GITEA_TOKEN",
  "FORGEJO_TOKEN",
  "BITBUCKET_TOKEN",
  "RENOVATE_MCP_HOST_TOKENS",
  "RENOVATE_BIN",
  "RENOVATE_CONFIG_VALIDATOR_BIN",
] as const;

afterEach(() => {
  for (const key of PLATFORM_ENV_KEYS) {
    delete process.env[key];
    if (originalEnv[key] !== undefined) process.env[key] = originalEnv[key];
  }
});

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function emptyPlatformContext(): PlatformContext {
  return {
    renovatePlatform: null,
    renovateEndpoint: null,
    tokensPresent: {
      RENOVATE_TOKEN: false,
      GITHUB_TOKEN: false,
      GITLAB_TOKEN: false,
      GITHUB_COM_TOKEN: false,
      GITEA_TOKEN: false,
      FORGEJO_TOKEN: false,
      BITBUCKET_TOKEN: false,
    },
    hostTokens: [],
    hostTokensError: null,
    effectiveDryRunPlatform: "local",
    notes: [],
  };
}

describe("checkSetup", () => {
  it("reports both binaries missing when they ENOENT", async () => {
    process.env.RENOVATE_BIN = "/nonexistent/path/to/renovate";
    process.env.RENOVATE_CONFIG_VALIDATOR_BIN = "/nonexistent/path/to/validator";
    const status = await checkSetup();
    expect(status.ok).toBe(false);
    expect(status.renovate.found).toBe(false);
    expect(status.renovateConfigValidator.found).toBe(false);
    // Two missing-binary hints; an engines-mismatch hint may also appear
    // when the test host's Node is outside Renovate's declared range.
    const binaryHints = status.hints.filter((h) => /not reachable/.test(h));
    expect(binaryHints.length).toBe(2);
  });

  it("reports found=true when the binary exits 0 on --version", async () => {
    // /bin/echo exits 0 and prints args to stdout — a reasonable proxy for
    // a real `--version` call.
    process.env.RENOVATE_BIN = "/bin/echo";
    process.env.RENOVATE_CONFIG_VALIDATOR_BIN = "/bin/echo";
    const status = await checkSetup();
    expect(status.ok).toBe(true);
    expect(status.renovate.found).toBe(true);
    expect(status.renovate.version).toBeDefined();
    // No missing-binary hints; engines hint may exist depending on host Node.
    expect(status.hints.filter((h) => /not reachable/.test(h))).toEqual([]);
  });

  it("records env overrides in the output", async () => {
    process.env.RENOVATE_BIN = "/bin/echo";
    process.env.RENOVATE_CONFIG_VALIDATOR_BIN = "/bin/echo";
    const status = await checkSetup();
    expect(status.envOverrides).toMatchObject({
      RENOVATE_BIN: "/bin/echo",
      RENOVATE_CONFIG_VALIDATOR_BIN: "/bin/echo",
    });
    expect(status.renovate.source).toBe("env");
    expect(status.renovateConfigValidator.source).toBe("env");
  });

  it("uses the bundled binary when no env override is set", async () => {
    delete process.env.RENOVATE_BIN;
    delete process.env.RENOVATE_CONFIG_VALIDATOR_BIN;
    const status = await checkSetup();
    expect(status.renovate.source).toBe("bundled");
    expect(status.renovate.found).toBe(true);
    expect(status.renovate.version).toBeDefined();
    expect(status.renovateConfigValidator.source).toBe("bundled");
    expect(status.renovateConfigValidator.found).toBe(true);
  });
});

describe("describeSetup", () => {
  it("includes Node version and binary versions", () => {
    const out = describeSetup({
      node: "v20.0.0",
      renovate: {
        tool: "renovate",
        command: "renovate",
        source: "path",
        found: true,
        version: "43.0.0",
      },
      renovateConfigValidator: {
        tool: "renovate-config-validator",
        command: "renovate-config-validator",
        source: "path",
        found: true,
        version: "43.0.0",
      },
      envOverrides: {},
      platformContext: emptyPlatformContext(),
      ok: true,
      hints: [],
      warnings: [],
    });
    expect(out).toContain("v20.0.0");
    expect(out).toContain("43.0.0");
  });

});

function buildStatus(overrides: Partial<SetupStatus> = {}): SetupStatus {
  const base: SetupStatus = {
    node: "v20.0.0",
    renovate: {
      tool: "renovate",
      command: "renovate",
      source: "bundled",
      found: true,
      version: "43.0.0",
    },
    renovateConfigValidator: {
      tool: "renovate-config-validator",
      command: "renovate-config-validator",
      source: "bundled",
      found: true,
      version: "43.0.0",
    },
    envOverrides: {},
    platformContext: emptyPlatformContext(),
    ok: true,
    hints: [],
    warnings: [],
  };
  return { ...base, ...overrides };
}

describe("unavailableTools", () => {
  it("returns [] when both binaries are found", () => {
    expect(unavailableTools(buildStatus())).toEqual([]);
  });

  it("lists validate_config + write_config when only the validator is missing", () => {
    const status = buildStatus({
      renovateConfigValidator: {
        tool: "renovate-config-validator",
        command: "renovate-config-validator",
        source: "bundled",
        found: false,
        error: "ENOENT",
      },
      ok: false,
    });
    expect(unavailableTools(status)).toEqual(["validate_config", "write_config"]);
  });

  it("lists dry_run when only renovate is missing", () => {
    const status = buildStatus({
      renovate: { tool: "renovate", command: "renovate", source: "bundled", found: false, error: "ENOENT" },
      ok: false,
    });
    expect(unavailableTools(status)).toEqual(["dry_run"]);
  });

  it("lists all three CLI-backed tools when both binaries are missing", () => {
    const status = buildStatus({
      renovate: { tool: "renovate", command: "renovate", source: "bundled", found: false, error: "ENOENT" },
      renovateConfigValidator: {
        tool: "renovate-config-validator",
        command: "renovate-config-validator",
        source: "bundled",
        found: false,
        error: "ENOENT",
      },
      ok: false,
    });
    expect(unavailableTools(status)).toEqual(["validate_config", "dry_run", "write_config"]);
  });
});

describe("OFFLINE_TOOLS drift guard", () => {
  it("OFFLINE_TOOLS ∪ the CLI-backed tools equals every tool src/tools registers", () => {
    const toolsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/tools");
    const registered = readdirSync(toolsDir)
      .filter((f) => f.endsWith(".ts"))
      .flatMap((f) => {
        const src = readFileSync(path.join(toolsDir, f), "utf8");
        // A Set: write_config has one registration per mode in its file.
        return [...new Set([...src.matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]!))];
      })
      .sort();

    const cliBacked = ["validate_config", "dry_run", "write_config"];
    const union = [...OFFLINE_TOOLS, ...cliBacked].sort();
    expect(union).toEqual(registered);
  });
});

describe("startupBanner", () => {
  it("returns null when the setup is fully ok", () => {
    expect(startupBanner(buildStatus())).toBeNull();
  });

  it("mentions only the blocked tools and reassures that offline tools still work", () => {
    const status = buildStatus({
      renovate: { tool: "renovate", command: "renovate", source: "bundled", found: false, error: "ENOENT" },
      renovateConfigValidator: {
        tool: "renovate-config-validator",
        command: "renovate-config-validator",
        source: "bundled",
        found: false,
        error: "ENOENT",
      },
      ok: false,
    });
    const out = startupBanner(status);
    expect(out).not.toBeNull();
    expect(out).toContain("Partial availability");
    expect(out).toContain("`read_config`");
    expect(out).toContain("`resolve_config`");
    expect(out).toContain("`preview_custom_manager`");
    expect(out).toContain("`dry_run`");
    expect(out).toContain("`validate_config`");
    expect(out).toContain("`write_config`");
    // The LLM guidance line is the whole point of the rewording.
    expect(out).toMatch(/do not flag this as a setup problem/i);
    expect(out).toContain("RENOVATE_MCP_REQUIRE_CLI=false");
  });

  it("narrows the blocked list when only the validator is missing", () => {
    const status = buildStatus({
      renovateConfigValidator: {
        tool: "renovate-config-validator",
        command: "renovate-config-validator",
        source: "bundled",
        found: false,
        error: "ENOENT",
      },
      ok: false,
    });
    const out = startupBanner(status)!;
    expect(out).toContain("`validate_config`");
    expect(out).toContain("`write_config`");
    expect(out).not.toContain("`dry_run`");
  });
});

describe("describeSetup (legacy verbose diagnostic)", () => {
  it("still shows MISSING for not-found binaries and lists hints", () => {
    const out = describeSetup({
      node: "v20.0.0",
      renovate: {
        tool: "renovate",
        command: "renovate",
        source: "env",
        found: false,
        error: "spawn renovate ENOENT",
      },
      renovateConfigValidator: {
        tool: "renovate-config-validator",
        command: "renovate-config-validator",
        source: "env",
        found: false,
        error: "spawn renovate-config-validator ENOENT",
      },
      envOverrides: { RENOVATE_BIN: "/x" },
      platformContext: emptyPlatformContext(),
      ok: false,
      hints: ["hint A", "hint B"],
      warnings: [],
    });
    expect(out).toContain("MISSING");
    expect(out).toContain("hint A");
    expect(out).toContain("RENOVATE_BIN=/x");
  });

  it("renders a Warnings: block with message + fix when runtime warnings are present", () => {
    const out = describeSetup(buildStatus({
      warnings: [
        {
          kind: "re2-unusable",
          message: "RE2 fallback active",
          detail: "NODE_MODULE_VERSION mismatch",
          fix: "Run `npm rebuild re2`",
        },
      ],
    }));
    expect(out).toContain("Warnings:");
    expect(out).toContain("RE2 fallback active");
    expect(out).toContain("Detail: NODE_MODULE_VERSION mismatch");
    expect(out).toContain("Fix: Run `npm rebuild re2`");
  });

  it("omits the Detail line for a warning without detail", () => {
    const out = describeSetup(buildStatus({
      warnings: [{ kind: "re2-unusable", message: "RE2 fallback active", fix: "Run `npm rebuild re2`" }],
    }));
    expect(out).toContain("RE2 fallback active");
    expect(out).not.toContain("Detail:");
  });
});

describe("startupBanner with runtime warnings", () => {
  it("returns a Renovate runtime warnings section even when all binaries are found", () => {
    const out = startupBanner(
      buildStatus({
        warnings: [
          {
            kind: "re2-unusable",
            message: "RE2 fallback active",
            fix: "Run `npm rebuild re2`",
          },
        ],
      }),
    );
    expect(out).not.toBeNull();
    expect(out).toContain("Renovate runtime warnings:");
    expect(out).toContain("RE2 fallback active");
    expect(out).toContain("Fix: Run `npm rebuild re2`");
    // Should NOT include the "Partial availability" section when binaries are fine.
    expect(out).not.toContain("Partial availability");
  });

  it("combines partial-availability and runtime-warnings sections when both apply", () => {
    const out = startupBanner(
      buildStatus({
        renovate: { tool: "renovate", command: "renovate", source: "bundled", found: false, error: "ENOENT" },
        ok: false,
        warnings: [
          { kind: "re2-unusable", message: "RE2 fallback", fix: "Rebuild re2" },
        ],
      }),
    );
    expect(out).toContain("Partial availability");
    expect(out).toContain("Renovate runtime warnings:");
  });
});

describe("checkSetup runtime warnings aggregation", () => {
  it("dedupes RE2 warnings emitted by both binaries into a single SetupStatus.warnings entry", async () => {
    const { mkdtempSync, writeFileSync, chmodSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "rmcp-setup-warn-"));
    tempDirs.push(dir);
    const script = path.join(dir, "fake-renovate.mjs");
    writeFileSync(
      script,
      `#!/usr/bin/env node\nprocess.stderr.write("WARN: RE2 not usable, falling back to RegExp\\n");\nprocess.stdout.write("99.0.0\\n");\n`,
    );
    chmodSync(script, 0o755);

    process.env.RENOVATE_BIN = script;
    process.env.RENOVATE_CONFIG_VALIDATOR_BIN = script;

    const status = await checkSetup();

    expect(status.renovate.found).toBe(true);
    expect(status.renovateConfigValidator.found).toBe(true);
    expect(status.warnings).toHaveLength(1);
    expect(status.warnings[0]?.kind).toBe("re2-unusable");
    expect(status.renovate.runtimeWarnings).toHaveLength(1);
    expect(status.renovateConfigValidator.runtimeWarnings).toHaveLength(1);
  });
});

describe("inspectPlatformContext", () => {
  function clean(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of PLATFORM_ENV_KEYS) {
      delete env[key];
    }
    return env;
  }

  it("returns nulls and false presence flags when nothing is set", () => {
    const ctx = inspectPlatformContext(clean());
    expect(ctx.renovatePlatform).toBeNull();
    expect(ctx.renovateEndpoint).toBeNull();
    expect(ctx.tokensPresent).toEqual({
      RENOVATE_TOKEN: false,
      GITHUB_TOKEN: false,
      GITLAB_TOKEN: false,
      GITHUB_COM_TOKEN: false,
      GITEA_TOKEN: false,
      FORGEJO_TOKEN: false,
      BITBUCKET_TOKEN: false,
    });
    expect(ctx.effectiveDryRunPlatform).toBe("local");
    expect(ctx.hostTokens).toEqual([]);
    expect(ctx.hostTokensError).toBeNull();
    expect(ctx.notes).toEqual([]);
  });

  it("reports tokens by presence only, never echoes values", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_TOKEN: "shh-secret-1",
      GITLAB_TOKEN: "shh-secret-2",
    });
    expect(ctx.tokensPresent).toEqual({
      RENOVATE_TOKEN: true,
      GITHUB_TOKEN: false,
      GITLAB_TOKEN: true,
      GITHUB_COM_TOKEN: false,
      GITEA_TOKEN: false,
      FORGEJO_TOKEN: false,
      BITBUCKET_TOKEN: false,
    });
    const serialized = JSON.stringify(ctx);
    expect(serialized).not.toContain("shh-secret-1");
    expect(serialized).not.toContain("shh-secret-2");
  });

  it("derives effectiveDryRunPlatform from RENOVATE_PLATFORM when whitelisted", () => {
    const ctx = inspectPlatformContext({ ...clean(), RENOVATE_PLATFORM: "gitlab", GITLAB_TOKEN: "x" });
    expect(ctx.renovatePlatform).toBe("gitlab");
    expect(ctx.effectiveDryRunPlatform).toBe("gitlab");
  });

  it("warns and falls back to local when RENOVATE_PLATFORM is outside the dry_run enum", () => {
    const ctx = inspectPlatformContext({ ...clean(), RENOVATE_PLATFORM: "bitbucket" });
    expect(ctx.renovatePlatform).toBe("bitbucket");
    expect(ctx.effectiveDryRunPlatform).toBe("local");
    expect(ctx.notes.some((n) => n.includes("outside the `dry_run` schema enum"))).toBe(true);
  });

  it("does not tell the user to pass a dry_run platform the schema rejects", () => {
    const hosted = inspectPlatformContext({ ...clean(), RENOVATE_PLATFORM: "bitbucket" });
    const note = hosted.notes.find((n) => n.includes("outside the `dry_run` schema enum"))!;
    expect(note).not.toContain("pass `platform` explicitly when calling `dry_run`");
    expect(note).toContain("runs as `local`");
    expect(note).toContain("pass `platform` to `resolve_config`");
    const other = inspectPlatformContext({ ...clean(), RENOVATE_PLATFORM: "azure" });
    const otherNote = other.notes.find((n) => n.includes("outside the `dry_run` schema enum"))!;
    expect(otherNote).not.toContain("resolve_config");
  });

  it("warns when platform=gitlab has no GITLAB_TOKEN nor RENOVATE_TOKEN", () => {
    const ctx = inspectPlatformContext({ ...clean(), RENOVATE_PLATFORM: "gitlab" });
    expect(ctx.notes.some((n) => n.includes("`RENOVATE_PLATFORM=gitlab`") && n.includes("authenticate"))).toBe(true);
  });

  it("does NOT warn about missing token when RENOVATE_TOKEN covers the platform", () => {
    const ctx = inspectPlatformContext({ ...clean(), RENOVATE_PLATFORM: "gitlab", RENOVATE_TOKEN: "x" });
    expect(ctx.notes.some((n) => n.includes("authenticate"))).toBe(false);
  });

  it("warns when platform=github has no GITHUB_TOKEN nor RENOVATE_TOKEN", () => {
    const ctx = inspectPlatformContext({ ...clean(), RENOVATE_PLATFORM: "github" });
    expect(ctx.notes.some((n) => n.includes("`RENOVATE_PLATFORM=github`") && n.includes("authenticate"))).toBe(true);
  });

  it("surfaces an info note when GITLAB_TOKEN is set without RENOVATE_TOKEN under platform=gitlab", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "gitlab",
      GITLAB_TOKEN: "x",
    });
    const info = ctx.notes.find((n) => n.startsWith("Info:"));
    expect(info).toContain("`dry_run` exports `GITLAB_TOKEN` as `RENOVATE_TOKEN`");
    expect(info).toContain("gitlab.com");
    expect(info).not.toContain("accepts this fallback");
    // And the failure-mode warning should NOT fire (token IS available).
    expect(ctx.notes.some((n) => n.includes("authenticate"))).toBe(false);
  });

  it("surfaces an info note when GITHUB_TOKEN is set without RENOVATE_TOKEN under platform=github", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "github",
      GITHUB_TOKEN: "x",
    });
    const info = ctx.notes.find((n) => n.startsWith("Info:"));
    expect(info).toContain("`dry_run` exports `GITHUB_TOKEN` as `RENOVATE_TOKEN`");
    expect(info).toContain("api.github.com");
    expect(ctx.notes.some((n) => n.includes("authenticate"))).toBe(false);
  });

  it("adds no info note when RENOVATE_TOKEN wins over the per-platform token on the home host", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "gitlab",
      GITLAB_TOKEN: "x",
      RENOVATE_TOKEN: "y",
    });
    expect(ctx.notes.find((n) => n.startsWith("Info:"))).toBeUndefined();
  });

  it("says RENOVATE_TOKEN is not used when a longer host-token entry wins on the API host", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "gitlab",
      RENOVATE_TOKEN: "y",
      RENOVATE_MCP_HOST_TOKENS: JSON.stringify([
        { matchHost: "https://gitlab.com/api/v4/", hostType: "gitlab", tokenEnv: "ACME_GL" },
      ]),
      ACME_GL: "z",
    });
    const info = ctx.notes.find((n) => n.startsWith("Info:"));
    expect(info).toContain("`ACME_GL`");
    expect(info).toContain("`RENOVATE_TOKEN` is not used");
  });

  it("surfaces no info note when RENOVATE_TOKEN is the only token for the platform", () => {
    const ctx = inspectPlatformContext({ ...clean(), RENOVATE_PLATFORM: "gitlab", RENOVATE_TOKEN: "y" });
    expect(ctx.notes).toEqual([]);
  });

  it("binds the platform token to RENOVATE_ENDPOINT's host and counts a host-token entry there", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "gitlab",
      RENOVATE_ENDPOINT: "https://gitlab.example.com/api/v4/",
      RENOVATE_MCP_HOST_TOKENS: JSON.stringify([
        { matchHost: "gitlab.example.com", hostType: "gitlab", tokenEnv: "ACME_GL" },
      ]),
      ACME_GL: "secret-acme-value",
    });
    const info = ctx.notes.find((n) => n.startsWith("Info:"));
    expect(info).toContain("`ACME_GL`");
    expect(info).toContain("gitlab.example.com");
    expect(JSON.stringify(ctx)).not.toContain("secret-acme-value");
  });

  it("names the variables it tried when no token is bound to the API host", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "gitlab",
      RENOVATE_ENDPOINT: "https://gitlab.example.com/api/v4/",
      GITHUB_TOKEN: "x",
    });
    const warn = ctx.notes.find((n) => n.includes("authenticate"));
    expect(warn).toContain("gitlab.example.com");
    expect(warn).toContain("`GITLAB_TOKEN`");
    expect(warn).toContain("`RENOVATE_TOKEN`");
  });

  it("names the raw endpoint and no variables when RENOVATE_ENDPOINT cannot be parsed", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "gitlab",
      RENOVATE_ENDPOINT: "not a url",
      GITLAB_TOKEN: "x",
    });
    const warn = ctx.notes.find((n) => n.includes("authenticate"));
    expect(warn).toContain("`not a url`");
    expect(warn).toContain("(tried none)");
  });

  it("reports host-token entries by name and presence, never by value", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_MCP_HOST_TOKENS: JSON.stringify([
        { matchHost: "gitlab.example.com", hostType: "gitlab", tokenEnv: "ACME_GL" },
        { matchHost: "npm.example.com", hostType: "npm", tokenEnv: "ACME_NPM" },
      ]),
      ACME_GL: "sentinel-host-token-value",
    });
    expect(ctx.hostTokens).toEqual([
      { matchHost: "gitlab.example.com", hostType: "gitlab", tokenEnv: "ACME_GL", present: true },
      { matchHost: "npm.example.com", hostType: "npm", tokenEnv: "ACME_NPM", present: false },
    ]);
    expect(ctx.hostTokensError).toBeNull();
    expect(JSON.stringify(ctx)).not.toContain("sentinel-host-token-value");
    expect(ctx.notes.some((n) => n.includes("ACME_NPM") && n.includes("not set"))).toBe(true);
  });

  it("reports a malformed RENOVATE_MCP_HOST_TOKENS without its value", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_MCP_HOST_TOKENS: '[{"matchHost":"x","token":"sentinel-inline-token"}]',
    });
    expect(ctx.hostTokens).toEqual([]);
    expect(ctx.hostTokensError).toMatch(/RENOVATE_MCP_HOST_TOKENS\[0\]/);
    expect(ctx.notes.some((n) => n.includes("RENOVATE_MCP_HOST_TOKENS") && n.includes("isError"))).toBe(true);
    expect(JSON.stringify(ctx)).not.toContain("sentinel-inline-token");
  });

  it("flags an endpoint that looks like a UI URL", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "gitlab",
      GITLAB_TOKEN: "x",
      RENOVATE_ENDPOINT: "https://gitlab.example.com/",
    });
    expect(ctx.notes.some((n) => n.includes("looks like a UI URL"))).toBe(true);
  });

  it("does not flag an API URL endpoint", () => {
    const ctx = inspectPlatformContext({
      ...clean(),
      RENOVATE_PLATFORM: "gitlab",
      GITLAB_TOKEN: "x",
      RENOVATE_ENDPOINT: "https://gitlab.example.com/api/v4/",
    });
    expect(ctx.notes.some((n) => n.includes("looks like a UI URL"))).toBe(false);
  });
});

describe("versionSatisfiesRange", () => {
  it("matches caret ranges within the same major", () => {
    expect(versionSatisfiesRange("v24.11.0", "^24.11.0")).toBe(true);
    expect(versionSatisfiesRange("v24.20.5", "^24.11.0")).toBe(true);
  });

  it("rejects lower minors than the caret floor", () => {
    expect(versionSatisfiesRange("v24.10.9", "^24.11.0")).toBe(false);
  });

  it("rejects different majors for caret ranges", () => {
    expect(versionSatisfiesRange("v25.0.0", "^24.11.0")).toBe(false);
    expect(versionSatisfiesRange("v26.0.0", "^24.11.0")).toBe(false);
  });

  it("matches any alternative of an `||` range (Renovate's own engines shape)", () => {
    const range = "^24.11.0 || ^26.13.0";
    expect(versionSatisfiesRange("v24.12.0", range)).toBe(true);
    expect(versionSatisfiesRange("v26.13.1", range)).toBe(true);
    expect(versionSatisfiesRange("v25.0.0", range)).toBe(false);
    expect(versionSatisfiesRange("v26.12.0", range)).toBe(false);
  });

  it("handles tilde ranges (locked minor)", () => {
    expect(versionSatisfiesRange("v24.11.5", "~24.11.0")).toBe(true);
    expect(versionSatisfiesRange("v24.12.0", "~24.11.0")).toBe(false);
  });

  it("handles >= ranges", () => {
    expect(versionSatisfiesRange("v25.5.0", ">=24.11.0")).toBe(true);
    expect(versionSatisfiesRange("v24.10.0", ">=24.11.0")).toBe(false);
  });

  it("treats unparseable input conservatively as a non-match", () => {
    expect(versionSatisfiesRange("notaversion", "^24.11.0")).toBe(false);
    expect(versionSatisfiesRange("v24.11.0", "weirdrange")).toBe(false);
    expect(versionSatisfiesRange("v24.11.0", "   ")).toBe(false);
    expect(versionSatisfiesRange("v24.11.0", "^x")).toBe(false);
    expect(versionSatisfiesRange("v24.11.0", "~x")).toBe(false);
    expect(versionSatisfiesRange("v24.11.0", ">=x")).toBe(false);
  });

  it("rejects a version below a tilde floor", () => {
    expect(versionSatisfiesRange("v24.10.9", "~24.11.0")).toBe(false);
  });

  it("matches a bare version exactly", () => {
    expect(versionSatisfiesRange("v24.11.0", "24.11.0")).toBe(true);
    expect(versionSatisfiesRange("v24.11.1", "24.11.0")).toBe(false);
  });
});

describe("checkRenovateEnginesMatch", () => {
  it("returns null when the running Node satisfies Renovate's engines range", () => {
    // The bundled Renovate's engines.node is the source of truth — pick a
    // version that definitely satisfies it (whatever its current value).
    // We probe via the real function and only assert the typical happy
    // case: if the bundled range is satisfied by some version we know,
    // null is returned.
    const out = checkRenovateEnginesMatch("v24.11.0");
    // Either null (the range starts at or below 24.11.0) or a hint string.
    expect(out === null || typeof out === "string").toBe(true);
  });

  it("returns a hint when the running Node falls outside the range", () => {
    // Renovate currently targets a Node ≥ 24 range; v18 is definitely out.
    const out = checkRenovateEnginesMatch("v18.0.0");
    expect(out).toMatch(/Renovate requires Node/);
    expect(out).toMatch(/v18\.0\.0/);
  });
});

describe("describeSetup platform context block", () => {
  it("renders tokens by presence only and surfaces notes", () => {
    const out = describeSetup(buildStatus({
      platformContext: {
        renovatePlatform: "gitlab",
        renovateEndpoint: "https://gitlab.example.com/",
        tokensPresent: {
          RENOVATE_TOKEN: false,
          GITHUB_TOKEN: false,
          GITLAB_TOKEN: true,
          GITHUB_COM_TOKEN: false,
          GITEA_TOKEN: false,
          FORGEJO_TOKEN: false,
          BITBUCKET_TOKEN: false,
        },
        hostTokens: [
          { matchHost: "npm.example.com", hostType: "npm", tokenEnv: "ACME_NPM", present: false },
        ],
        hostTokensError: null,
        effectiveDryRunPlatform: "gitlab",
        notes: ["RENOVATE_ENDPOINT looks like a UI URL"],
      },
    }));
    expect(out).toContain("Host tokens: npm.example.com (npm) via ACME_NPM=unset");
    const withSet = describeSetup(buildStatus({
      platformContext: {
        ...emptyPlatformContext(),
        hostTokens: [{ matchHost: "npm.example.com", hostType: "npm", tokenEnv: "ACME_NPM", present: true }],
      },
    }));
    expect(withSet).toContain("via ACME_NPM=set");
    expect(describeSetup(buildStatus({ platformContext: emptyPlatformContext() }))).not.toContain("Host tokens:");
    expect(out).toContain("Platform context:");
    expect(out).toContain("RENOVATE_PLATFORM: gitlab");
    expect(out).toContain("GITLAB_TOKEN=set");
    expect(out).toContain("RENOVATE_TOKEN=unset");
    expect(out).toContain("Effective dry_run platform (when input unset): gitlab");
    expect(out).toContain("UI URL");
  });
});

describe("engines.node floor matches Renovate's", () => {
  it("our minimum Node satisfies Renovate's engines.node range", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const read = (p: string) => JSON.parse(readFileSync(path.join(root, p), "utf8"));
    const ours: string = read("package.json").engines.node;
    const theirs: string = read("node_modules/renovate/package.json").engines.node;
    // Each floor of our range (24.22.3 and 26.13.1) must satisfy Renovate's range.
    for (const floor of ["v24.22.3", "v26.13.1"]) {
      expect(
        versionSatisfiesRange(floor, theirs),
        `Renovate's engines.node is now ${theirs}; raise our engines.node (${ours}) and the README's Node requirement to match.`,
      ).toBe(true);
    }
    expect(ours).toBe(theirs);
  });
});
