import { Router, type Request, type Response } from "express";
import { z } from "zod";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { logger } from "../../shared/logger.js";
import { auth } from "./auth.js";
import { requireAuth, toIdValue, type BechedawUserDoc } from "./actor.js";

/**
 * Bechedaw auth API (Prompt 08):
 * - POST /auth/register — own wrapper (ADR-009): validates the password
 *   policy, maps Buy/Sell intent server-side (BR-CORE-04), calls Better
 *   Auth sign-up with only client-legitimate fields, then applies the
 *   privileged role/sellerStatus write. Clients never set role directly.
 * - GET /users/me — DB-fresh current profile.
 */
const registerSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100),
  email: z.string().trim().toLowerCase().email("Enter a valid email address"),
  password: z.string().min(6, "Password must be at least 6 characters"),
  intent: z.enum(["buy", "sell"]),
  phone: z.string().trim().max(30).optional(),
  address: z.string().trim().max(300).optional(),
  businessName: z.string().trim().max(100).optional(),
  businessDescription: z.string().trim().max(2000).optional(),
});

function rejectPrivilegedFields(body: unknown): void {
  if (typeof body !== "object" || body === null) return;
  const privileged = ["role", "sellerStatus", "isBanned", "isFeatured", "status"];
  const found = privileged.filter((k) => k in (body as Record<string, unknown>));
  if (found.length > 0) {
    throw ApiError.validation(
      `Fields cannot be set directly: ${found.join(", ")}`,
    );
  }
}

export function createAuthRouter(): Router {
  const router = Router();

  router.post("/auth/register", async (req: Request, res: Response) => {
    rejectPrivilegedFields(req.body);
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({
          field: i.path.join("."),
          message: i.message,
        })),
      );
    }
    const { name, email, password, intent, phone, address, businessName, businessDescription } =
      parsed.data;

    if (!/[A-Z]/.test(password) || !/[a-z]/.test(password)) {
      throw ApiError.validation(
        "Password must contain at least one uppercase and one lowercase letter",
      );
    }

    let userId: string;
    try {
      const result = await auth.api.signUpEmail({
        body: {
          name,
          email,
          password,
          ...(phone ? { phone } : {}),
          ...(address ? { address } : {}),
          ...(businessName ? { businessName } : {}),
          ...(businessDescription ? { businessDescription } : {}),
        },
      });
      userId = result.user.id;
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      logger.warn({ code: e.code, status: e.status }, "signUpEmail failed");
      if (e.status === 422 || e.code === "USER_ALREADY_EXISTS") {
        throw ApiError.conflict(
          "An account with this email already exists. Try logging in instead.",
        );
      }
      throw new ApiError(
        typeof e.status === "number" && e.status >= 400 && e.status < 500
          ? e.status
          : 400,
        "VALIDATION_ERROR",
        "Could not create your account. Check your details and try again.",
      );
    }

    const role = intent === "sell" ? "seller" : "user";
    const sellerStatus = intent === "sell" ? "pending" : "not_applied";
    const users = getDb().collection<BechedawUserDoc>("users");
    try {
      await users.updateOne(
        { _id: toIdValue(userId) },
        { $set: { role, sellerStatus } },
      );
    } catch (err) {
      // Compensation: never leave a half-privileged account behind.
      logger.error({ err }, "Privileged write after sign-up failed; rolling back user");
      await users.deleteOne({ _id: toIdValue(userId) }).catch(() => undefined);
      const idValues = [userId, toIdValue(userId)];
      await getDb().collection("account").deleteMany({ userId: { $in: idValues } }).catch(() => undefined);
      await getDb().collection("session").deleteMany({ userId: { $in: idValues } }).catch(() => undefined);
      throw new ApiError(500, "INTERNAL_ERROR", "Could not complete registration");
    }

    res.status(201).json({
      success: true,
      data: { id: userId, email, role, sellerStatus },
    });
  });

  router.get("/users/me", requireAuth, async (req: Request, res: Response) => {
    const user = await getDb()
      .collection<BechedawUserDoc>("users")
      .findOne({ _id: toIdValue(req.actor!.id) });
    if (!user) throw ApiError.unauthenticated();
    // Explicit allowlist — never return credential/account fields.
    res.json({
      success: true,
      data: {
        id: String(user._id),
        name: user.name ?? null,
        email: user.email ?? null,
        image: user.image ?? null,
        phone: user.phone ?? null,
        address: user.address ?? null,
        role: user.role ?? "user",
        sellerStatus: user.sellerStatus ?? "not_applied",
        isBanned: user.isBanned === true,
        businessName: user.businessName ?? null,
        businessDescription: user.businessDescription ?? null,
        wishlist: Array.isArray(user.wishlist) ? user.wishlist : [],
      },
    });
  });

  return router;
}
