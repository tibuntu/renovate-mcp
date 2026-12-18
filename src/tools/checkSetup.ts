import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode, type ServiceRuntime } from "../lib/serverMode.js";
import { checkRenovateEnginesMatch, checkSetup, describeSetup, type BinaryStatus } from "../lib/setupCheck.js";
import { pathString, repoString } from "../lib/inputLimits.js";
import { NETWORK_READ_ONLY_ANNOTATIONS, toolInput } from "../lib/toolInputs.js";
import { repoAllowed } from "../lib/serviceConfig.js";
import { probeRepo, repoNameError } from "../lib/repoFetch.js";
import { selectToken } from "../lib/hostTokens.js";
import { z } from "zod";

const SERVICE_DESCRIPTION =
  "Report this service's state: whether the Renovate CLI and config validator are available (with versions), the git version, the platform and clone host repositories are fetched from, whether an allowlist and an auth token are set, whether it can open pull requests, and which tokens are present (names only, never values). Pass an optional `repo` to check that it is a valid name and on the allowlist; `allowed` does not mean the service's token can read it. Add `probe: true` to ask the host whether it can (one `git ls-remote`, no clone); without it nothing is fetched. Useful when other tools fail or a repository cannot be fetched.";

const binary = (b: BinaryStatus) => ({ found: b.found, ...(b.version ? { version: b.version } : {}) });

type ServiceInput = { repo?: string; probe?: boolean };

/** `repo` in the service report: name rules, then the allowlist, then (only with `probe`) one `git ls-remote`. */
async function repoReport(service: ServiceRuntime, { repo, probe }: ServiceInput, hints: string[], signal?: AbortSignal) {
  if (repo === undefined) {
    if (probe) hints.push("`probe` needs a `repo`: nothing was probed.");
    return undefined;
  }
  const nameError = repoNameError(repo);
  if (nameError) return { name: repo, error: nameError };
  if (!repoAllowed(service.config.allowedRepos, repo)) return { name: repo, allowed: false };
  const tokenNote =
    "For a private repository the token must include it (for a fine-grained GitHub token: its repository selection).";
  if (!probe) {
    hints.push(
      `\`allowed\` only means the allowlist permits \`${repo}\`; whether this service's token can read it is not known until it is fetched. ${tokenNote} Pass \`probe: true\` to check now.`,
    );
    return { name: repo, allowed: true };
  }
  const probed = await probeRepo(service, repo, { signal });
  if (probed.readable === false) {
    hints.push(`\`${repo}\` is on the allowlist but could not be read. ${tokenNote}`);
  }
  if (probed.readable && probed.empty) {
    hints.push(`\`${repo}\` is readable but has no commits: tools that fetch it will fail until it has one.`);
  }
  return { name: repo, allowed: true, ...probed };
}

/** The service-mode report: no path, no token value, and no fetch unless `probe` is set. */
async function serviceReport(service: ServiceRuntime, input: ServiceInput, signal?: AbortSignal) {
  const { config, gitVersion } = service;
  const status = await checkSetup();
  const cloneHost = new URL(config.cloneBaseUrl).hostname;
  const { platformContext } = status;
  // Own hints only: the stdio ones name binary paths.
  const hints: string[] = [];
  if (!status.renovate.found) hints.push("renovate is not available on this service.");
  if (!status.renovateConfigValidator.found) hints.push("renovate-config-validator is not available on this service.");
  const engine = checkRenovateEnginesMatch(process.version);
  if (engine) hints.push(engine);
  if (!selectToken(`${config.cloneBaseUrl}/`, config.platform, process.env, { githubComToken: false }).token) {
    hints.push(`No token is set for ${cloneHost}: only public repositories can be fetched.`);
  }
  if (config.allowedRepos.length === 0) hints.push("The allowlist is empty: every repository is refused.");
  const repo = await repoReport(service, input, hints, signal);
  const payload = {
    mode: "service",
    ok: status.ok,
    renovate: binary(status.renovate),
    renovateConfigValidator: binary(status.renovateConfigValidator),
    git: { found: true, version: gitVersion },
    platform: config.platform,
    cloneHost,
    allowlistSet: config.allowedRepos.length > 0,
    authRequired: config.authToken !== undefined || config.oauth !== undefined,
    oauth: config.oauth?.provider.kind ?? null,
    pullRequests: config.write !== undefined,
    tokensPresent: platformContext.tokensPresent,
    hostTokens: platformContext.hostTokens,
    ...(repo ? { repo } : {}),
    hints,
  };
  const summary = status.ok
    ? `Renovate service on ${config.platform} (${cloneHost}): ready.`
    : `Renovate service on ${config.platform} (${cloneHost}): NOT ready, see hints.`;
  return `${summary}\n\n${JSON.stringify(payload, null, 2)}`;
}

const stdioInput = z.object({
  repoPath: pathString(
    "Absolute path to a repository root. When set, the tool also returns a `repoContext` block diagnosing the repo's git origin, config endpoint/platform, endpoint reachability, and token coverage.",
  ).optional(),
});

export function registerCheckSetup(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  const service = mode.kind === "service" ? mode.service : null;
  server.registerTool(
    "check_setup",
    {
      title: "Check Renovate MCP setup",
      annotations: NETWORK_READ_ONLY_ANNOTATIONS,
      description: service
        ? SERVICE_DESCRIPTION
        : "Report whether the Renovate CLI and config validator are reachable, their versions, and any env overrides in effect. Pass an optional `repoPath` to also diagnose the target repo's environment: parses the `.git/config` origin remote, reads any `endpoint`/`platform` in the repo's renovate config, probes endpoint reachability (using the same `https://`-only public-host allowlist as `dry_run`), and cross-references all three with token presence — surfaces actionable hints like 'set GITHUB_TOKEN before running dry_run'. The probe sends no credentials. Useful when other tools fail with a spawn error or unexpected validation output.",
      // Typed as the stdio shape; in service mode the strict `repo` shape replaces it.
      inputSchema: service
        ? (toolInput(mode, {
            repo: repoString(
              "Repository as `owner/repo` on the service's platform. Checked against the name rules and the allowlist; not fetched.",
            ).optional(),
            probe: z
              .boolean()
              .describe(
                "With `repo`: also ask the host whether the service's token can read it (`git ls-remote`, no clone). Reported as `repo.readable`. Default false.",
              )
              .optional(),
          }) as unknown as typeof stdioInput)
        : stdioInput,
    },
    async (input, ctx) => {
      // Never isError: an incomplete setup is a successful diagnosis (see `ok`).
      if (service) {
        const text = await serviceReport(service, input as ServiceInput, ctx?.mcpReq.signal);
        return { content: [{ type: "text", text }] };
      }
      const { repoPath } = input;
      const status = await checkSetup(repoPath !== undefined ? { repoPath } : {});
      const summary = describeSetup(status);
      const payload = JSON.stringify(status, null, 2);
      return {
        content: [
          {
            type: "text",
            text: `${summary}\n\n${payload}`,
          },
        ],
      };
    },
  );
}
