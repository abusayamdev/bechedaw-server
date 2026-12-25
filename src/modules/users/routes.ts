import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { requireAuth, toIdValue, type BechedawUserDoc } from "../auth/actor.js";

/**
 * User profile, wishlist and overview. Profile edits are owner-only;
 * privileged fields are never accepted from the client.
 */
const profileBody = z.strictObject({
  name: z.string().trim().min(1).max(100).optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  address: z.string().trim().max(300).nullable().optional(),
  businessName: z.string().trim().max(100).nullable().optional(),
  businessDescription: z.string().trim().max(2000).nullable().optional(),
});

export function createUsersRouter(): Router {
  const router = Router();
  const users = () => getDb().collection<BechedawUserDoc>("users");

  router.get("/me", requireAuth, async (req: Request, res: Response) => {
    const user = await users().findOne({ _id: toIdValue(req.actor!.id) });
    if (!user) throw ApiError.unauthenticated();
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

  router.patch("/me", requireAuth, async (req: Request, res: Response) => {
    const parsed = profileBody.safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    const set: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(parsed.data)) {
      if (value !== undefined) set[key] = value;
    }
    if (Object.keys(set).length === 0) {
      throw ApiError.validation("Nothing to update");
    }
    await users().updateOne({ _id: toIdValue(req.actor!.id) }, { $set: set });
    const updated = await users().findOne({ _id: toIdValue(req.actor!.id) });
    res.json({
      success: true,
      data: {
        name: updated?.name ?? null,
        phone: updated?.phone ?? null,
        address: updated?.address ?? null,
        businessName: updated?.businessName ?? null,
        businessDescription: updated?.businessDescription ?? null,
      },
    });
  });

  // Wishlist: add/remove a listing id
  router.post("/me/wishlist/:listingId", requireAuth, async (req: Request, res: Response) => {
    const id = String(req.params.listingId ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.validation("Invalid listing");
    const col = getDb().collection<{ _id: string | ObjectId; wishlist?: ObjectId[] }>("users");
    await col.updateOne(
      { _id: toIdValue(req.actor!.id) },
      { $addToSet: { wishlist: new ObjectId(id) } },
    );
    res.json({ success: true, data: { id, saved: true } });
  });

  router.delete("/me/wishlist/:listingId", requireAuth, async (req: Request, res: Response) => {
    const id = String(req.params.listingId ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.validation("Invalid listing");
    const col = getDb().collection<{ _id: string | ObjectId; wishlist?: ObjectId[] }>("users");
    await col.updateOne(
      { _id: toIdValue(req.actor!.id) },
      { $pull: { wishlist: new ObjectId(id) } },
    );
    res.json({ success: true, data: { id, saved: false } });
  });

  return router;
}
