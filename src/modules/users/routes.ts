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
  image: z.string().trim().url("Image must be a valid URL").max(500).nullable().optional(),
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
        image: updated?.image ?? null,
        phone: updated?.phone ?? null,
        address: updated?.address ?? null,
        businessName: updated?.businessName ?? null,
        businessDescription: updated?.businessDescription ?? null,
      },
    });
  });

  // Buyer overview aggregated from orders, reviews and the user document
  router.get("/me/overview", requireAuth, async (req: Request, res: Response) => {
    const buyerId = req.actor!.id;
    const db = getDb();
    const since = new Date();
    since.setDate(1);
    since.setHours(0, 0, 0, 0);
    since.setMonth(since.getMonth() - 5);
    const paidAndKept = {
      $and: [{ $eq: ["$paymentStatus", "paid"] }, { $ne: ["$status", "cancelled"] }],
    };

    const [orderAgg, monthlySpending, reviewCount, user] = await Promise.all([
      db
        .collection("orders")
        .aggregate<{
          totalOrders: number;
          activeOrders: number;
          deliveredOrders: number;
          totalSpent: number;
        }>([
          { $match: { buyerId } },
          {
            $group: {
              _id: null,
              totalOrders: { $sum: 1 },
              activeOrders: {
                $sum: { $cond: [{ $in: ["$status", ["pending", "confirmed", "shipped"]] }, 1, 0] },
              },
              deliveredOrders: { $sum: { $cond: [{ $eq: ["$status", "delivered"] }, 1, 0] } },
              totalSpent: {
                $sum: { $cond: [paidAndKept, { $toDouble: "$amount" }, 0] },
              },
            },
          },
        ])
        .toArray()
        .catch(() => []),
      db
        .collection("orders")
        .aggregate<{ _id: string; spent: number; orders: number }>([
          {
            $match: {
              buyerId,
              paymentStatus: "paid",
              status: { $ne: "cancelled" },
              createdAt: { $gte: since },
            },
          },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
              spent: { $sum: { $toDouble: "$amount" } },
              orders: { $sum: 1 },
            },
          },
          { $sort: { _id: -1 } },
          { $limit: 6 },
        ])
        .toArray()
        .catch(() => []),
      db
        .collection("reviews")
        .countDocuments({ reviewerId: buyerId, moderationState: "visible" })
        .catch(() => 0),
      users().findOne(
        { _id: toIdValue(buyerId) },
        { projection: { wishlist: 1 } },
      ),
    ]);

    const t = orderAgg[0];
    const wishlistIds = Array.isArray(user?.wishlist) ? user.wishlist : [];
    // Only live listings count, matching what the wishlist page can show.
    const wishlistCount =
      wishlistIds.length === 0
        ? 0
        : await db
            .collection("listings")
            .countDocuments({ _id: { $in: wishlistIds }, status: "approved" })
            .catch(() => wishlistIds.length);
    res.json({
      success: true,
      data: {
        totalOrders: t?.totalOrders ?? 0,
        activeOrders: t?.activeOrders ?? 0,
        deliveredOrders: t?.deliveredOrders ?? 0,
        totalSpent: t?.totalSpent ?? 0,
        wishlistCount,
        reviewsCount: reviewCount,
        monthlySpending: monthlySpending.reverse(),
      },
    });
  });

  // Wishlist: add/remove a listing id (only live listings can be saved)
  router.post("/me/wishlist/:listingId", requireAuth, async (req: Request, res: Response) => {
    const id = String(req.params.listingId ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.validation("Invalid listing");
    const listing = await getDb()
      .collection("listings")
      .findOne({ _id: new ObjectId(id), status: "approved" }, { projection: { _id: 1 } });
    if (!listing) throw ApiError.notFound("This listing is no longer available");
    const col = getDb().collection<{ _id: string | ObjectId; wishlist?: ObjectId[] }>("users");
    await col.updateOne(
      { _id: toIdValue(req.actor!.id) },
      { $addToSet: { wishlist: new ObjectId(id) } },
    );
    res.json({ success: true, data: { id, saved: true } });
  });

  // Idempotent remove: works even if the listing was deleted meanwhile.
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
