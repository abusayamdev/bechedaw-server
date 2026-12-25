import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";

import { config } from "./config/env.js";
import { pingDb } from "./database/client.js";
import { errorHandler, notFoundHandler } from "./middlewares/errorHandler.js";

/**
 * Express application factory (Prompt 06 foundation).
 * Mount-order contracts for later prompts (SYSTEM_ARCHITECTURE §4.2/§9):
 *   1. CORS (exact CLIENT_ORIGIN when configured)
 *   2. Better Auth handler at /api/auth/*   ← Prompt 08, BEFORE any body parser
 *   3. Payment callback raw-body route       ← Prompt 14, before JSON parser
 *   4. express.json() + module routers       ← Prompts 08+
 *   5. 404 + global error handler (last)
 */
export function createApp() {
  const app = express();
  app.disable("x-powered-by");

  app.use((req: Request, res: Response, next: NextFunction) => {
    const requestId = req.header("x-request-id") ?? randomUUID();
    res.setHeader("x-request-id", requestId);
    res.locals.requestId = requestId;
    next();
  });

  if (config.clientOrigin) {
    app.use(
      cors({
        origin: [config.clientOrigin],
        credentials: true,
      }),
    );
  }

  app.use(express.json({ limit: "1mb" }));

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ success: true, data: { status: "ok" } });
  });

  app.get("/ready", async (_req: Request, res: Response) => {
    const dbOk = await pingDb();
    if (!dbOk) {
      res.status(503).json({
        success: false,
        error: { code: "NOT_READY", message: "Database not ready" },
      });
      return;
    }
    res.json({ success: true, data: { status: "ready" } });
  });

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
