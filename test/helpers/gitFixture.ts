import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createLimiter, type ServiceConfig } from "../../src/lib/serviceConfig.js";
import type { ServiceRuntime } from "../../src/lib/serverMode.js";

const exec = promisify(execFile);

/**
 * Env for fixture git: no inherited GIT_* (a GIT_DIR from a hook or rebase
 * would point these commands at the outer repository) and no user/system
 * config (signing, hooks, templates).
 */
function fixtureEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
}

const git = (cwd: string, ...args: string[]) =>
  exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], {
    cwd,
    env: fixtureEnv(),
  });

type Files = Record<string, string | { symlink: string }>;

async function writeFiles(dir: string, files: Files): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    await mkdir(path.dirname(p), { recursive: true });
    if (typeof content === "string") await writeFile(p, content);
    else await symlink(content.symlink, p);
  }
}

/** Create bare repos under one temp root with real git. `files` values are file contents; a value `{ symlink: target }` makes a symlink. Empty `files` makes a repo with no commits. `branches[repo]` adds branches off main, each holding `marker.txt` = its name. */
export async function makeFixtureHost(
  repos: Record<string, Files>,
  opts: { branches?: Record<string, string[]> } = {},
): Promise<{ baseUrl: string; root: string; remove(): Promise<void> }> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "renovate-mcp-githost-")));
  const work = path.join(root, ".work");
  for (const [name, files] of Object.entries(repos)) {
    const src = path.join(work, name);
    await mkdir(src, { recursive: true });
    await git(src, "init", "-q", "-b", "main");
    if (Object.keys(files).length) {
      await writeFiles(src, files);
      await git(src, "add", "-A");
      await git(src, "commit", "-q", "-m", "init");
      for (const branch of opts.branches?.[name] ?? []) {
        await git(src, "checkout", "-q", "-b", branch, "main");
        await writeFile(path.join(src, "marker.txt"), branch);
        await git(src, "add", "-A");
        await git(src, "commit", "-q", "-m", branch);
      }
      await git(src, "checkout", "-q", "main");
    }
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await git(root, "clone", "-q", "--bare", src, path.join(root, `${name}.git`));
  }
  await rm(work, { recursive: true, force: true });
  return { baseUrl: `file://${root}`, root, remove: () => rm(root, { recursive: true, force: true }) };
}

/** A ServiceRuntime for tests: platform github, the given allowlist, cloneBaseUrl = fixture baseUrl. */
export function testRuntime(
  baseUrl: string,
  allowedRepos: string[],
  overrides: Partial<ServiceConfig> = {},
): ServiceRuntime {
  const config: ServiceConfig = {
    port: 0,
    allowedRepos,
    maxConcurrentRuns: 2,
    maxConcurrentFetches: 4,
    maxReportBytes: 64_000,
    platform: "github",
    cloneBaseUrl: baseUrl,
    apiBaseUrl: "https://api.github.com",
    ...overrides,
  };
  return {
    config,
    fetches: createLimiter(config.maxConcurrentFetches),
    runs: createLimiter(config.maxConcurrentRuns),
    gitVersion: "git version test",
  };
}
