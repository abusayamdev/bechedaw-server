import type { NextFunction, Request, Response } from "express";

import { ApiError } from "../shared/errors.js";
import { logger } from "../shared/logger.js";

/** JSON 404 for unmatched API routes, in the standard error envelope. */
export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({
    success: false,
    error: { code: "NOT_FOUND", message: "Route not found" },
  });
}

/**
 * Global error handler (must be mounted last).
 * ApiError → its status/code/message. Anything else → generic 500 with
 * full detail logged server-side only (never leaked, XCUT-004).
 */
export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void {
  if (err instanceof ApiError) {
    res.status(err.status).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    });
    return;
  }
  logger.error({ err }, "Unhandled error");
  res.status(500).json({
    success: false,
    error: { code: "INTERNAL_ERROR", message: "Internal server error" },
  });
}
