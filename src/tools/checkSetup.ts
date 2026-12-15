import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode, type ServiceRuntime } from "../lib/serverMode.js";
import { checkRenovateEnginesMatch, checkSetup, describeSetup, type BinaryStatus } from "../lib/setupCheck.js";
import { pathString, repoString } from "../lib/inputLimits.js";
import { NETWORK_READ_ONLY_ANNOTATIONS, toolInput } from "../lib/toolInputs.js";
import { repoAllowed } from "../lib/serviceConfig.js";
import { repoNameError } from "../lib/repoFetch.js";
import { selectToken } from "../lib/hostTokens.js";
import { z } from "zod";

const SERVICE_DESCRIPTION =
  "Report this service's state: whether the Renovate CLI and config validator are available (with versions), the git version, the platform and clone host repositories are fetched from, whether an allowlist and an auth token are set, and which tokens are present (names only, never values). Pass an optional `repo` to check that it is a valid name and allowed by the service. Fetches nothing. Useful when other tools fail or a repository cannot be fetched.";

const binary = (b: BinaryStatus) => ({ found: b.found, ...(b.version ? { version: b.version } : {}) });

/** The service-mode report: no path, no token value, no fetch. */
async function serviceReport({ config, gitVersion }: ServiceRuntime, repo: string | undefined) {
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
  const nameError = repo === undefined ? null : repoNameError(repo);
  const payload = {
    mode: "service",
    ok: status.ok,
    renovate: binary(status.renovate),
    renovateConfigValidator: binary(status.renovateConfigValidator),
    git: { found: true, version: gitVersion },
    platform: config.platform,
    cloneHost,
    allowlistSet: config.allowedRepos.length > 0,
    authRequired: config.authToken !== undefined,
    tokensPresent: platformContext.tokensPresent,
    hostTokens: platformContext.hostTokens,
    ...(repo === undefined
      ? {}
      : { repo: nameError ? { name: repo, error: nameError } : { name: repo, allowed: repoAllowed(config.allowedRepos, repo) } }),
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
              "Repository as `owner/repo` on the service's platform. Checked against the name rules and the allowlist; never fetched.",
            ).optional(),
          }) as unknown as typeof stdioInput)
        : stdioInput,
    },
    async (input) => {
      // Never isError: an incomplete setup is a successful diagnosis (see `ok`).
      if (service) {
        const text = await serviceReport(service, (input as { repo?: string }).repo);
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
