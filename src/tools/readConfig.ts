import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { locateConfig } from "../lib/configLocations.js";
import {
  NO_CONFIG_FOUND,
  OFFLINE_READ_ONLY_ANNOTATIONS,
  repoFields,
  toolInput,
  withRepo,
} from "../lib/toolInputs.js";

export function registerReadConfig(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "read_config",
    {
      title: "Read Renovate config",
      annotations: OFFLINE_READ_ONLY_ANNOTATIONS,
      description:
        "Locate and parse the Renovate configuration in a repository. Searches, in Renovate's own priority order, for renovate.json(|c|5), .github/renovate.json(|c|5), .gitlab/renovate.json(|c|5), .renovaterc, .renovaterc.json(|c|5), and finally the 'renovate' field of package.json.",
      inputSchema: toolInput(mode, {
        ...repoFields(
          mode,
          mode.kind === "service" ? "Repository (`owner/repo`) to read" : "Absolute path to the repository root",
        ),
      }),
    },
    async (input, ctx) =>
      withRepo(mode, input, ctx?.mcpReq.signal, async (dir, label) => {
      const located = await locateConfig(dir);
      if (!located) {
        const hint = mode.kind === "stdio" ? " Create one with write_config." : "";
        return {
          content: [{ type: "text", text: `${NO_CONFIG_FOUND} in ${label}.${hint}` }],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                path: located.relPath,
                format: located.format,
                config: located.config,
              },
              null,
              2,
            ),
          },
        ],
      };
      }),
  );
}
