import pino from "pino";

import { config } from "../config/env.js";

/**
 * Structured logger. Auth headers, cookies, passwords, tokens and
 * secrets are redacted so they never end up in log output.
 */
export const logger = pino({
  level: config.nodeEnv === "test" ? "silent" : "info",
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "*.password",
      "*.token",
      "*.secret",
      "*.apiKey",
      "*.gatewayResponse",
    ],
    censor: "[REDACTED]",
  },
});
