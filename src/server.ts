import "dotenv/config";

import type { Server } from "node:http";

import { createApp } from "./app.js";
import { config } from "./config/env.js";
import { closeDb } from "./database/client.js";
import { logger } from "./shared/logger.js";

const app = createApp();
const server: Server = app.listen(config.port, () => {
  logger.info(
    { port: config.port, env: config.nodeEnv, dbConfigured: Boolean(config.mongoUri) },
    "Bechedaw API listening",
  );
});

async function shutdown(signal: string): Promise<void> {
  logger.info({ signal }, "Shutting down");
  server.close(async () => {
    await closeDb();
    process.exit(0);
  });
  // Do not hang forever on keep-alive connections.
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
