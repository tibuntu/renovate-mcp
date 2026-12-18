// stderr-only logging for the MCP stdio server.
// stdout carries JSON-RPC frames — anything written there corrupts the next
// message the client receives, so error output must never go through console.log.

const PREFIX = "[renovate-mcp]";

function formatReason(reason: unknown): string {
  if (reason instanceof Error) {
    return reason.stack ?? `${reason.name}: ${reason.message}`;
  }
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

export function logError(message: string, reason?: unknown): void {
  const suffix = reason === undefined ? "" : `: ${formatReason(reason)}`;
  process.stderr.write(`${PREFIX} ${message}${suffix}\n`);
}

/** Service mode: one line per tool call. Never pass input content here beyond a validated repository name. */
export function logToolCall(tool: string, repo: string | undefined, ms: number, outcome: "ok" | "error" | "threw"): void {
  process.stderr.write(`${PREFIX} tool=${tool} repo=${repo ?? "-"} ms=${ms} outcome=${outcome}\n`);
}

/** Service mode: one line per pull request `write_config` opened or updated. Pass only validated or server-generated values. */
export function logPullRequest(
  action: "opened" | "updated",
  repo: string,
  branch: string,
  commit: string,
  url: string | undefined,
): void {
  process.stderr.write(`${PREFIX} pull_request action=${action} repo=${repo} branch=${branch} commit=${commit} url=${url ?? "-"}\n`);
}

/** Service mode with OAuth: one line per sign-in outcome. `who` and `detail` are flattened to one printable line. */
export function logOAuth(event: "sign_in" | "sign_in_refused" | "sign_in_failed", who: string, detail?: string): void {
  const flat = (s: string) => s.replace(/[^\x21-\x7e]+/g, "_").slice(0, 200);
  process.stderr.write(`${PREFIX} oauth event=${event} user=${flat(who) || "-"}${detail ? ` detail=${JSON.stringify(detail.slice(0, 300))}` : ""}\n`);
}
