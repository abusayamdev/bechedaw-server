import { Router, type Request, type Response } from "express";
import { MongoServerError, ObjectId } from "mongodb";
import { z } from "zod";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { requireAuth, requireRole, type BechedawUserDoc } from "../auth/actor.js";

/**
 * Reviews. One review per order, only by the order's buyer, only after
 * delivery. The unique index on orderId is the database backstop; the
 * service pre-checks give friendly errors. Admin can hide abusive
 * reviews (moderationState) while keeping the audit trail.
 */
interface OrderDoc {
  _id: ObjectId;
  buyerId: string;
  sellerId: string;
  listingId: ObjectId;
  status: string;
}

interface ReviewDoc {
  _id: ObjectId;
  orderId: ObjectId;
  reviewerId: string;
  sellerId: string;
  listingId: ObjectId;
  rating: number;
  comment: string;
  moderationState: "visible" | "removed";
  moderatedBy?: string | null;
  moderatedAt?: Date | null;
  moderationReason?: string | null;
  createdAt: Date;
}

const reviewBody = z.strictObject({
  orderId: z.string().refine((v) => ObjectId.isValid(v), "Invalid order"),
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().min(1, "Comment is required").max(1000),
});

function serialize(doc: ReviewDoc & { reviewerName?: string | null; listingTitle?: string | null }) {
  return {
    _id: String(doc._id),
    orderId: String(doc.orderId),
    reviewerId: doc.reviewerId,
    sellerId: doc.sellerId,
    listingId: String(doc.listingId),
    rating: doc.rating,
    comment: doc.comment,
    moderationState: doc.moderationState,
    createdAt: doc.createdAt,
    reviewerName: doc.reviewerName ?? null,
    listingTitle: doc.listingTitle ?? null,
  };
}

async function enrich(docs: ReviewDoc[]) {
  if (docs.length === 0) return [];
  const userIds = [...new Set(docs.map((d) => d.reviewerId))];
  const listingIds = [...new Set(docs.map((d) => String(d.listingId)))].map(
    (id) => new ObjectId(id),
  );
  const [users, listings] = await Promise.all([
    getDb()
      .collection<BechedawUserDoc>("users")
      .find({ _id: { $in: userIds.map((id) => (ObjectId.isValid(id) ? new ObjectId(id) : id)) } })
      .toArray()
      .catch(() => []),
    getDb()
      .collection<{ _id: ObjectId; title?: string }>("listings")
      .find({ _id: { $in: listingIds } })
      .toArray()
      .catch(() => []),
  ]);
  const nameMap = new Map(users.map((u) => [String(u._id), String(u.name ?? "")]));
  const titleMap = new Map(listings.map((l) => [String(l._id), String(l.title ?? "")]));
  return docs.map((d) =>
    serialize({
      ...d,
      reviewerName: nameMap.get(d.reviewerId) ?? null,
      listingTitle: titleMap.get(String(d.listingId)) ?? null,
    }),
  );
}

export function createReviewsRouter(): Router {
  const router = Router();
  const col = () => getDb().collection<ReviewDoc>("reviews");

  let indexReady: Promise<void> | null = null;
  const ensureReviewIndex = () => {
    if (!indexReady) {
      indexReady = col()
        .createIndex({ orderId: 1 }, { unique: true })
        .then(() => undefined)
        .catch((err) => {
          indexReady = null;
          throw err;
        });
    }
    return indexReady;
  };

  // Submit review
  router.post("/", requireAuth, async (req: Request, res: Response) => {
    await ensureReviewIndex();
    const parsed = reviewBody.safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    const orderId = new ObjectId(parsed.data.orderId);
    const order = await getDb().collection<OrderDoc>("orders").findOne({ _id: orderId });
    if (!order) throw ApiError.notFound("Order not found");
    if (order.buyerId !== req.actor!.id) {
      throw ApiError.forbidden("Only the buyer of this order can review it");
    }
    if (order.status !== "delivered") {
      throw ApiError.conflict("You can review only delivered orders");
    }
    const existing = await col().findOne({ orderId });
    if (existing) {
      throw ApiError.conflict("You have already reviewed this order");
    }
    const doc: ReviewDoc = {
      _id: new ObjectId(),
      orderId,
      reviewerId: req.actor!.id,
      sellerId: order.sellerId,
      listingId: order.listingId,
      rating: parsed.data.rating,
      comment: parsed.data.comment,
      moderationState: "visible",
      moderatedBy: null,
      moderatedAt: null,
      moderationReason: null,
      createdAt: new Date(),
    };
    try {
      await col().insertOne(doc);
    } catch (err) {
      // Unique index raced us — the duplicate check is the DB backstop.
      if (err instanceof MongoServerError && err.code === 11000) {
        throw ApiError.conflict("You have already reviewed this order");
      }
      throw err;
    }
    res.status(201).json({ success: true, data: serialize(doc) });
  });

  // My reviews
  router.get("/me", requireAuth, async (req: Request, res: Response) => {
    const rows = await col()
      .find({ reviewerId: req.actor!.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
    res.json({ success: true, data: await enrich(rows) });
  });

  // Reviews received as a seller (visible ones only)
  router.get("/seller/me", requireAuth, async (req: Request, res: Response) => {
    const rows = await col()
      .find({ sellerId: req.actor!.id, moderationState: "visible" })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    res.json({ success: true, data: await enrich(rows) });
  });

  // Latest visible reviews across the platform (used for home testimonials)
  router.get("/public", async (_req: Request, res: Response) => {
    const rows = await col()
      .find({ moderationState: "visible" })
      .sort({ createdAt: -1 })
      .limit(6)
      .toArray();
    res.json({ success: true, data: await enrich(rows) });
  });

  // Public reviews for a listing
  router.get("/listing/:listingId", async (req: Request, res: Response) => {    const id = String(req.params.listingId ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.validation("Invalid listing");
    const rows = await col()
      .find({ listingId: new ObjectId(id), moderationState: "visible" })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
    res.json({ success: true, data: await enrich(rows) });
  });

  return router;
}

/** Admin review moderation. */
export function createAdminReviewsRouter(): Router {
  const router = Router();
  router.use(requireAuth, requireRole("admin"));
  const col = () => getDb().collection<ReviewDoc>("reviews");

  router.get("/", async (req: Request, res: Response) => {
    const filter: Record<string, unknown> = {};
    if (typeof req.query.moderationState === "string" && req.query.moderationState) {
      filter.moderationState = req.query.moderationState;
    }
    const rows = await col().find(filter).sort({ createdAt: -1 }).limit(100).toArray();
    res.json({ success: true, data: await enrich(rows) });
  });

  router.post("/:id/remove", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Review not found");
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : null;
    const result = await col().updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          moderationState: "removed",
          moderatedBy: req.actor!.id,
          moderatedAt: new Date(),
          moderationReason: reason,
        },
      },
    );
    if (result.matchedCount === 0) throw ApiError.notFound("Review not found");
    res.json({ success: true, data: { id, moderationState: "removed" } });
  });

  router.post("/:id/restore", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Review not found");
    const result = await col().updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          moderationState: "visible",
          moderatedBy: null,
          moderatedAt: null,
          moderationReason: null,
        },
      },
    );
    if (result.matchedCount === 0) throw ApiError.notFound("Review not found");
    res.json({ success: true, data: { id, moderationState: "visible" } });
  });

  return router;
}
