import pino from "pino";

import { config } from "../config/env.js";

/**
 * Structured logger (SYSTEM_ARCHITECTURE §11, ADR-016).
 * Redaction denylist is a security control (THREAT_MODEL T-18): auth headers,
 * cookies, passwords, tokens and secrets must never reach log output.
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
