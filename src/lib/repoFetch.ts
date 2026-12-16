import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createScrubber } from "./hostRulesConfig.js";
import { selectToken } from "./hostTokens.js";
import type { HostedPlatform } from "./gitRemote.js";
import { BRANCH_NAME_MAX_BYTES, REPO_COPY_MAX_BYTES, REPO_COPY_MAX_FILES, REPOSITORY_MAX_BYTES } from "./inputLimits.js";
import { logError } from "./log.js";
import {
  CommandAbortedError,
  CommandTimeoutError,
  formatMissingBinaryError,
  gitBin,
  run,
  trackTemp,
  untrackTemp,
} from "./renovateCli.js";
import type { CopyLimits } from "./repoCopy.js";
import type { ServiceRuntime } from "./serverMode.js";
import { repoAllowed } from "./serviceConfig.js";

/**
 * Service mode's only way to a repository: an allowlisted `owner/repo` on the
 * service's platform becomes a throwaway shallow clone with symlinks checked
 * out as plain files, no hooks, no submodules, no LFS, and the token passed
 * as an env-only header (never argv, never `.git/config`).
 */

export const FETCH_TIMEOUT_MS = 120_000;
export const PROBE_TIMEOUT_MS = 30_000;

const SEGMENT = /^[A-Za-z0-9._-]+$/;

function segmentsOk(value: string, minSegments: number, maxBytes: number): boolean {
  if (Buffer.byteLength(value) > maxBytes) return false;
  const parts = value.split("/");
  return (
    parts.length >= minSegments &&
    parts.every((p) => SEGMENT.test(p) && p !== "." && p !== ".." && !p.startsWith("-"))
  );
}

export function repoNameError(repo: string): string | null {
  if (segmentsOk(repo, 2, REPOSITORY_MAX_BYTES) && !repo.endsWith(".git")) return null;
  return `\`repo\` must be \`owner/repo\` on this service's platform, not a URL or path (got: ${repo}).`;
}

export function refNameError(ref: string): string | null {
  if (segmentsOk(ref, 1, BRANCH_NAME_MAX_BYTES)) return null;
  return `\`ref\` must be a branch or tag name (got: ${ref}).`;
}

/**
 * Null when `version` (as `git --version` prints it after "git version") is at
 * least 2.32, else the one-line refusal. Older git silently ignores
 * GIT_CONFIG_COUNT/KEY/VALUE (2.31) and GIT_CONFIG_GLOBAL (2.32), which carry
 * every clone hardening setting below.
 */
export function gitVersionError(version: string): string | null {
  const m = /^(\d+)\.(\d+)/.exec(version);
  if (m && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 32))) return null;
  return `Service mode needs git 2.32 or newer (found ${JSON.stringify(version)}): older git ignores the clone hardening settings.`;
}

export type FetchResult = { ok: true; dir: string; remove(): Promise<void> } | { ok: false; error: string };

const TOKEN_USER: Record<HostedPlatform, string> = {
  github: "x-access-token",
  bitbucket: "x-token-auth",
  gitlab: "oauth2",
  gitea: "oauth2",
  forgejo: "oauth2",
};

// The operator's private-CA settings are the only inherited GIT_* that reach the clone.
const KEPT_GIT_ENV = new Set(["GIT_SSL_CAINFO", "GIT_SSL_CAPATH"]);

/** The hardened git environment of every service-mode git call; `token` (when given) travels as an env-only header scoped to `baseUrl`. */
export function gitEnv(baseUrl: string, platform: HostedPlatform, token: string | undefined): NodeJS.ProcessEnv {
  // Drop every inherited GIT_* (GIT_DIR, GIT_SSH_COMMAND, GIT_CONFIG_PARAMETERS, …) except the
  // operator's CA settings. GIT_SSL_NO_VERIFY is dropped with the rest, so verification cannot be
  // switched off from the environment.
  // `run()` spreads process.env, and spawn skips undefined values.
  const env: NodeJS.ProcessEnv = {};
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_") && !KEPT_GIT_ENV.has(k)) env[k] = undefined;
  const config: Array<[string, string]> = [
    ["core.symlinks", "false"],
    ["core.hooksPath", "/dev/null"],
    ["credential.helper", ""],
    ["http.followRedirects", "false"],
  ];
  if (token) {
    const basic = Buffer.from(`${TOKEN_USER[platform]}:${token}`).toString("base64");
    config.push([`http.${baseUrl}/.extraHeader`, `Authorization: Basic ${basic}`]);
  }
  config.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_LFS_SKIP_SMUDGE: "1",
    // file: only for the test fixture host; a real cloneBaseUrl is always https.
    GIT_ALLOW_PROTOCOL: baseUrl.startsWith("file:") ? "file" : "https",
    GIT_CONFIG_COUNT: String(config.length),
  };
}

/** True when `dir` (lstat walk, `.git` included) holds more than `maxFiles` files or `maxBytes` bytes; stops at the first overrun. */
async function overCaps(dir: string, maxFiles: number, maxBytes: number): Promise<boolean> {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const p = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(p);
        continue;
      }
      files++;
      bytes += (await fs.lstat(p)).size;
      if (files > maxFiles || bytes > maxBytes) return true;
    }
  }
  return false;
}

const notAllowed = (repo: string) =>
  `\`${repo}\` is not on this service's allowlist. The operator sets it with RENOVATE_MCP_ALLOWED_REPOS.`;

const busy = (max: number) => `Service is busy: ${max} repository fetches are already in flight. Retry shortly.`;

// One message for every failed clone or probe, so a caller cannot tell which repos or refs exist.
const notFetched = (repo: string, ref?: string) =>
  `Could not fetch \`${repo}\`${ref === undefined ? "" : ` at \`${ref}\``}: the repository or ref does not exist, or this service's token cannot read it.`;

/** The read token for the clone host: the only token that fetches. */
export const cloneToken = (config: ServiceRuntime["config"]) =>
  selectToken(`${config.cloneBaseUrl}/`, config.platform, process.env, { githubComToken: false }).token;

/** `readable` is absent when the probe could not answer (not allowed, busy, timed out, cancelled, no git). */
export type ProbeResult = { readable: true; empty?: true } | { readable: false; error: string } | { readable?: undefined; error: string };

/**
 * Whether the service's token can read `repo`, without cloning: one
 * `git ls-remote` for HEAD, behind the same name and allowlist checks, with
 * the same token, environment and fetch slot. Writes nothing. `empty` marks a
 * readable repository without a commit, which `fetchRepo` still refuses.
 */
export async function probeRepo(
  service: ServiceRuntime,
  repo: string,
  options: { signal?: AbortSignal } = {},
): Promise<ProbeResult> {
  const { config } = service;
  const nameError = repoNameError(repo);
  if (nameError) return { error: nameError };
  if (!repoAllowed(config.allowedRepos, repo)) return { error: notAllowed(repo) };
  const release = service.fetches.tryAcquire();
  if (!release) return { error: busy(service.fetches.max) };
  const token = cloneToken(config);
  try {
    // --exit-code: 2 means the host answered and listed no HEAD, so the repository is readable but empty.
    const result = await run(gitBin(), ["ls-remote", "--exit-code", "--", `${config.cloneBaseUrl}/${repo}.git`, "HEAD"], {
      env: gitEnv(config.cloneBaseUrl, config.platform, token),
      timeoutMs: PROBE_TIMEOUT_MS,
      signal: options.signal,
    });
    if (result.exitCode === 0) return { readable: true };
    if (result.exitCode === 2) return { readable: true, empty: true };
    // git's stderr can name hosts and paths: log it, never return it.
    logError(`git ls-remote of ${repo} failed (exit ${result.exitCode})`, createScrubber(token ? [token] : [])(result.stderr));
    return { readable: false, error: notFetched(repo) };
  } catch (err) {
    if (err instanceof CommandTimeoutError) return { error: `Probing \`${repo}\` timed out after ${PROBE_TIMEOUT_MS / 1000} s.` };
    if (err instanceof CommandAbortedError) return { error: `Probing \`${repo}\` was cancelled.` };
    return { error: formatMissingBinaryError("git", err as Error) };
  } finally {
    release();
  }
}

export async function fetchRepo(
  service: ServiceRuntime,
  input: { repo: string; ref?: string },
  options: { signal?: AbortSignal; limits?: CopyLimits } = {},
): Promise<FetchResult> {
  const { repo, ref } = input;
  const { config } = service;
  const nameError = repoNameError(repo) ?? (ref === undefined ? null : refNameError(ref));
  if (nameError) return { ok: false, error: nameError };
  if (!repoAllowed(config.allowedRepos, repo)) return { ok: false, error: notAllowed(repo) };
  const release = service.fetches.tryAcquire();
  if (!release) return { ok: false, error: busy(service.fetches.max) };

  let parent: string | undefined;
  const remove = async () => {
    if (!parent) return;
    await fs.rm(parent, { recursive: true, force: true });
    untrackTemp(parent);
  };
  const fail = async (error: string): Promise<FetchResult> => {
    await remove();
    return { ok: false, error };
  };

  const token = cloneToken(config);
  try {
    const created = await fs.mkdtemp(path.join(tmpdir(), "renovate-mcp-fetch-")); // mode 0700
    trackTemp(created);
    parent = await fs.realpath(created);
    if (parent !== created) {
      untrackTemp(created);
      trackTemp(parent);
    }
    const dir = path.join(parent, "repo");
    const args = [
      "clone",
      "--depth", "1",
      "--single-branch",
      "--no-tags",
      "--no-recurse-submodules",
      "--template=",
      ...(ref === undefined ? [] : ["--branch", ref]),
      "--",
      `${config.cloneBaseUrl}/${repo}.git`,
      dir,
    ];
    let result;
    try {
      result = await run(gitBin(), args, {
        env: gitEnv(config.cloneBaseUrl, config.platform, token),
        cwd: parent,
        timeoutMs: FETCH_TIMEOUT_MS,
        signal: options.signal,
      });
    } catch (err) {
      if (err instanceof CommandTimeoutError) {
        return await fail(`Fetching \`${repo}\` timed out after ${FETCH_TIMEOUT_MS / 1000} s.`);
      }
      if (err instanceof CommandAbortedError) return await fail(`Fetching \`${repo}\` was cancelled.`);
      return await fail(formatMissingBinaryError("git", err as Error));
    } finally {
      release();
    }
    if (result.exitCode !== 0) {
      // git's stderr can name hosts, paths and ref lists: log it, never return it.
      logError(`git clone of ${repo} failed (exit ${result.exitCode})`, createScrubber(token ? [token] : [])(result.stderr));
      return await fail(notFetched(repo, ref));
    }
    // An empty repository clones with exit 0 and leaves only `.git`.
    if ((await fs.readdir(dir)).every((n) => n === ".git")) {
      logError(`git clone of ${repo} produced no commit (empty repository)`);
      return await fail(notFetched(repo, ref));
    }
    const maxFiles = options.limits?.maxFiles ?? REPO_COPY_MAX_FILES;
    const maxBytes = options.limits?.maxBytes ?? REPO_COPY_MAX_BYTES;
    if (await overCaps(dir, maxFiles, maxBytes)) {
      return await fail(
        `\`${repo}\` is larger than this service accepts (more than ${maxFiles} files or ${maxBytes} bytes).`,
      );
    }
    return { ok: true, dir, remove };
  } catch (err) {
    // mkdtemp/realpath/walk failures: nothing of git's in here, but keep the temp dir from leaking.
    release();
    logError(`fetch of ${repo} failed`, err);
    return await fail(notFetched(repo, ref));
  }
}
