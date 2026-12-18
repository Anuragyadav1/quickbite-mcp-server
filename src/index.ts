#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { QuickBiteClient } from "./client.js";
import { RateLimiter } from "./rateLimit.js";
import { stderrSink } from "./audit.js";
import { buildServer } from "./server.js";

const cfg = loadConfig();
const server = buildServer({
  client: new QuickBiteClient(cfg.apiUrl, { timeoutMs: cfg.timeoutMs }),
  token: cfg.token, jwtSecret: cfg.jwtSecret,
  readLimiter: new RateLimiter(cfg.readRpm), writeLimiter: new RateLimiter(cfg.writeRpm),
  audit: stderrSink, idempotency: new Map(),
});
await server.connect(new StdioServerTransport());
process.stderr.write("quickbite-mcp-server ready (stdio)\n");
