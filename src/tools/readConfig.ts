import type { McpServer } from "@modelcontextprotocol/server";
import { STDIO_MODE, type ServerMode } from "../lib/serverMode.js";
import { locateConfig } from "../lib/configLocations.js";
import { pathString } from "../lib/inputLimits.js";
import {
  assertRepoDir,
  NO_CONFIG_FOUND,
  OFFLINE_READ_ONLY_ANNOTATIONS,
} from "../lib/toolInputs.js";
import { z } from "zod";

export function registerReadConfig(server: McpServer, mode: ServerMode = STDIO_MODE): void {
  server.registerTool(
    "read_config",
    {
      title: "Read Renovate config",
      annotations: OFFLINE_READ_ONLY_ANNOTATIONS,
      description:
        "Locate and parse the Renovate configuration in a repository. Searches, in Renovate's own priority order, for renovate.json(|c|5), .github/renovate.json(|c|5), .gitlab/renovate.json(|c|5), .renovaterc, .renovaterc.json(|c|5), and finally the 'renovate' field of package.json.",
      inputSchema: z.object({
        repoPath: pathString("Absolute path to the repository root"),
      }),
    },
    async ({ repoPath }) => {
      const repoError = await assertRepoDir(repoPath);
      if (repoError) return { isError: true, content: [{ type: "text", text: repoError }] };
      const located = await locateConfig(repoPath);
      if (!located) {
        return {
          content: [
            {
              type: "text",
              text: `${NO_CONFIG_FOUND} in ${repoPath}. Create one with write_config.`,
            },
          ],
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
    },
  );
}
