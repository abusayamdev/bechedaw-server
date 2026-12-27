import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { toNodeHandler } from "better-auth/node";

import { config } from "./config/env.js";
import { pingDb } from "./database/client.js";
import { errorHandler, notFoundHandler } from "./middlewares/errorHandler.js";
import { rateLimit } from "./shared/rateLimit.js";
import { auth } from "./modules/auth/auth.js";
import { createAuthRouter } from "./modules/auth/routes.js";
import { createAdminRouter } from "./modules/admin/routes.js";
import {
  createAdminCategoriesRouter,
  createCategoriesRouter,
} from "./modules/categories/routes.js";
import {
  createAdminListingsRouter,
  createListingsRouter,
} from "./modules/listings/routes.js";
import {
  createAdminSellerApplicationsRouter,
  createSellersRouter,
} from "./modules/sellers/routes.js";
import { createUsersRouter } from "./modules/users/routes.js";
import {
  createAdminOrdersRouter,
  createOrdersRouter,
} from "./modules/orders/routes.js";
import {
  createAdminReviewsRouter,
  createReviewsRouter,
} from "./modules/reviews/routes.js";
import {
  createAdminPaymentsRouter,
  createPaymentsRouter,
} from "./modules/payments/routes.js";
import { createAiRouter } from "./modules/ai/routes.js";
import { createContactRouter } from "./modules/contact/routes.js";
import { createNotificationsRouter } from "./modules/notifications/routes.js";
import { createUploadsRouter } from "./modules/uploads/routes.js";

/**
 * Express application factory.
 * Mount order is normative (Better Auth Express docs):
 *   1. request-id
 *   2. CORS (exact CLIENT_ORIGIN when configured, credentials on)
 *   3. Better Auth handler at /api/auth/{*any} (Express 5 syntax) —
 *      BEFORE any body parser, which would consume the request stream
 *   4. express.json() + own /api/v1 routers
 *   5. health/ready, 404, global error handler (last)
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

  // Slow down credential brute force against the auth endpoints.
  app.use("/api/auth", rateLimit({ prefix: "auth", windowMs: 60_000, max: 30 }));
  app.all("/api/auth/{*any}", toNodeHandler(auth));

  // Stripe webhooks need the exact raw request body to verify signatures,
  // so they must be parsed before the JSON body parser below.
  app.use("/api/v1/payments/webhook", express.raw({ type: "application/json", limit: "1mb" }));

  app.use(express.json({ limit: "1mb" }));
  // The gateway callback posts form-encoded fields.
  app.use(express.urlencoded({ extended: false }));

  app.use("/api/v1", createAuthRouter());
  app.use("/api/v1/users", createUsersRouter());
  app.use("/api/v1/sellers", createSellersRouter());
  app.use("/api/v1/categories", createCategoriesRouter());
  app.use("/api/v1/listings", createListingsRouter());
  app.use("/api/v1/orders", createOrdersRouter());
  app.use("/api/v1/reviews", createReviewsRouter());
  app.use("/api/v1/payments", createPaymentsRouter());
  app.use("/api/v1/ai", rateLimit({ prefix: "ai", windowMs: 60_000, max: 20 }), createAiRouter());
  app.use("/api/v1/contact", rateLimit({ prefix: "contact", windowMs: 60_000, max: 10 }), createContactRouter());
  app.use("/api/v1/notifications", createNotificationsRouter());
  app.use("/api/v1/uploads", createUploadsRouter());
  app.use("/api/v1/admin/listings", createAdminListingsRouter());
  app.use("/api/v1/admin/categories", createAdminCategoriesRouter());
  app.use("/api/v1/admin/orders", createAdminOrdersRouter());
  app.use("/api/v1/admin/reviews", createAdminReviewsRouter());
  app.use("/api/v1/admin/payments", createAdminPaymentsRouter());
  app.use("/api/v1/admin/sellers/applications", createAdminSellerApplicationsRouter());
  app.use("/api/v1/admin", createAdminRouter());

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
