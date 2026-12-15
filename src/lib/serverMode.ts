import type { Limiter, ServiceConfig } from "./serviceConfig.js";

export interface ServiceRuntime {
  config: ServiceConfig;
  fetches: Limiter; // createLimiter(config.maxConcurrentFetches)
  runs: Limiter; // createLimiter(config.maxConcurrentRuns)
  gitVersion: string; // from `git --version` at startup
}

export type ServerMode = { kind: "stdio" } | { kind: "service"; service: ServiceRuntime };

export const STDIO_MODE: ServerMode = { kind: "stdio" };
