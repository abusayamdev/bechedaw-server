import type { NextFunction, Request, Response } from "express";
import { ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";

import { config } from "../../config/env.js";
import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";

/**
 * JWT verification + fresh actor load. Role/status always come from the
 * database record, never from token claims, so bans/promotions apply at once.
 * Signature/iss/aud/exp are verified against Better Auth's remote JWKS;
 * authorization data (role/sellerStatus/isBanned) is then re-loaded from
 * the persisted `users` record — token claims are never trusted for
 * privileges, so promotion/rejection/ban apply immediately.
 */
export interface Actor {
  id: string;
  name: string;
  email: string;
  role: string;
  sellerStatus: string;
  isBanned: boolean;
}

declare module "express-serve-static-core" {
  interface Request {
    actor?: Actor;
  }
}

/** Bechedaw `users` document as stored by Better Auth (ObjectId `_id`). */
export interface BechedawUserDoc {
  _id: string | ObjectId;
  [key: string]: unknown;
}

/**
 * BA subjects are hex strings, but the Mongo adapter stores `_id` as
 * ObjectId — queries must use the ObjectId form to match (type-sensitive).
 */
export function toIdValue(id: string): string | ObjectId {
  return ObjectId.isValid(id) ? new ObjectId(id) : id;
}

const jwks = config.betterAuthUrl
  ? createRemoteJWKSet(new URL(`${config.betterAuthUrl}/api/auth/jwks`))
  : null;

export async function requireAuth(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const header = req.header("authorization") ?? "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) {
      throw ApiError.unauthenticated();
    }
    if (!jwks || !config.betterAuthUrl) {
      throw new Error("BETTER_AUTH_URL is not configured for JWT verification");
    }
    const { payload } = await jwtVerify(token, jwks, {
      issuer: config.betterAuthUrl,
      audience: config.betterAuthUrl,
    });
    const subject =
      (typeof payload.sub === "string" && payload.sub) ||
      (typeof payload.id === "string" && payload.id) ||
      "";
    if (!subject) throw ApiError.unauthenticated();

    const user = await getDb()
      .collection<BechedawUserDoc>("users")
      .findOne({ _id: toIdValue(subject) });
    if (!user) throw ApiError.unauthenticated();

    const actor: Actor = {
      id: String(user._id),
      name: typeof user.name === "string" ? user.name : "",
      email: typeof user.email === "string" ? user.email : "",
      role: typeof user.role === "string" ? user.role : "user",
      sellerStatus:
        typeof user.sellerStatus === "string" ? user.sellerStatus : "not_applied",
      isBanned: user.isBanned === true,
    };
    if (actor.isBanned) {
      throw ApiError.forbidden("This account has been banned");
    }
    req.actor = actor;
    next();
  } catch (err) {
    if (err instanceof ApiError) {
      next(err);
      return;
    }
    // Any verification failure (bad signature/expired/wrong iss-aud) is a 401.
    next(ApiError.unauthenticated());
  }
}

/** Optional auth: attaches actor when a valid Bearer token is present, never fails. */
export async function optionalAuth(
  req: Request,
  _res: Response,
  next: NextFunction,
): Promise<void> {
  const header = req.header("authorization") ?? "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token || !jwks || !config.betterAuthUrl) {
    next();
    return;
  }
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: config.betterAuthUrl,
      audience: config.betterAuthUrl,
    });
    const subject =
      (typeof payload.sub === "string" && payload.sub) ||
      (typeof payload.id === "string" && payload.id) ||
      "";
    if (!subject) throw new Error("no subject");
    const user = await getDb()
      .collection<BechedawUserDoc>("users")
      .findOne({ _id: toIdValue(subject) });
    if (user && user.isBanned !== true) {
      req.actor = {
        id: String(user._id),
        name: typeof user.name === "string" ? user.name : "",
        email: typeof user.email === "string" ? user.email : "",
        role: typeof user.role === "string" ? user.role : "user",
        sellerStatus:
          typeof user.sellerStatus === "string" ? user.sellerStatus : "not_applied",
        isBanned: false,
      };
    }
  } catch {
    // Optional: invalid token on a public route is treated as guest.
  }
  next();
}

export function requireRole(...roles: string[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.actor) {
      next(ApiError.unauthenticated());
      return;
    }
    if (!roles.includes(req.actor.role)) {
      next(ApiError.forbidden());
      return;
    }
    next();
  };
}

/** Approved sellers only — pending/rejected sellers are blocked. */
export function requireApprovedSeller(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  if (!req.actor) {
    next(ApiError.unauthenticated());
    return;
  }
  if (req.actor.role !== "seller" || req.actor.sellerStatus !== "approved") {
    next(ApiError.forbidden("Seller account is not approved"));
    return;
  }
  next();
}
