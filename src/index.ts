#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { buildServer } from "./server.js";
import { STDIO_MODE } from "./lib/serverMode.js";
import { checkSetup } from "./lib/setupCheck.js";
import { logError } from "./lib/log.js";

// Register before any work: stdout carries JSON-RPC frames, so a stray Node-default
// log of an unhandled rejection / uncaught exception would corrupt MCP framing.
process.on("unhandledRejection", (reason) => {
  logError("unhandled rejection", reason);
});
process.on("uncaughtException", (err) => {
  logError("uncaught exception", err);
  process.exit(1);
});

if (process.platform === "win32") {
  process.stderr.write(
    "renovate-mcp does not support Windows. Supported platforms are Linux and macOS — see the `os` field in package.json. Run on WSL2 or a Linux/macOS host instead.\n",
  );
  process.exit(1);
}

const command = process.argv[2];
if (command === "serve") {
  await (await import("./serve.js")).serve();
} else if (command !== undefined) {
  process.stderr.write("Usage: renovate-mcp [serve]\n");
  process.exitCode = 1;
} else {
  const setup = await checkSetup();
  const server = buildServer(STDIO_MODE, setup);
  await server.connect(new StdioServerTransport());
}
