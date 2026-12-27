import { Router, type Request, type Response } from "express";
import { Decimal128, ObjectId } from "mongodb";
import { z } from "zod";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import {
  optionalAuth,
  requireApprovedSeller,
  requireAuth,
  requireRole,
  toIdValue,
  type BechedawUserDoc,
} from "../auth/actor.js";
import { notifyUser } from "../../shared/notifications.js";

/**
 * Listings: only approved sellers can create (starts pending), owners
 * edit/delete, admin moderation, public browse/search/detail.
 * Money stored as Decimal128; serialized back to numbers at the API.
 */
const CONDITIONS = ["new", "like-new", "used", "refurbished"] as const;
const STATUSES = ["pending", "approved", "rejected", "sold", "removed"] as const;

const listingBody = z.strictObject({
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().min(10).max(5000),
  images: z
    .array(z.string().trim().min(1).max(500))
    .min(1)
    .max(8),
  price: z.number().positive().max(100_000_000),
  currency: z.string().trim().length(3).optional(),
  categoryId: z.string().refine((v) => ObjectId.isValid(v), "Invalid category"),
  condition: z.enum(CONDITIONS),
  location: z.string().trim().min(1).max(80),
});

interface ListingDoc {
  _id: ObjectId;
  title: string;
  description: string;
  images: string[];
  price: Decimal128;
  currency: string;
  categoryId: ObjectId;
  condition: string;
  location: string;
  sellerId: string;
  status: string;
  isFeatured: boolean;
  views: number;
  rejectionReason?: string | null;
  removedReason?: string | null;
  reservation?: { orderId: ObjectId; expiresAt: Date } | null;
  createdAt: Date;
  updatedAt: Date;
}

function serialize(
  doc: ListingDoc,
  categoryName?: string,
  sellerName?: string,
  rating?: { avg: number; count: number },
) {
  const copy: ListingDoc & { priceNum?: number } = { ...doc };
  delete copy.priceNum;
  return {
    ...copy,
    _id: String(doc._id),
    categoryId: String(doc.categoryId),
    price: Number(doc.price.toString()),
    ...(categoryName ? { categoryName } : {}),
    ...(sellerName ? { sellerName } : {}),
    ratingAvg: rating ? Math.round(rating.avg * 10) / 10 : 0,
    ratingCount: rating?.count ?? 0,
  };
}

async function enrich(docs: ListingDoc[]) {
  if (docs.length === 0) return [];
  const db = getDb();
  const catIds = [...new Set(docs.map((d) => String(d.categoryId)))].map(
    (id) => new ObjectId(id),
  );
  const sellerIds = [...new Set(docs.map((d) => d.sellerId))];
  const listingIds = docs.map((d) => d._id);
  const [cats, sellers, ratingRows] = await Promise.all([
    db.collection("categories").find({ _id: { $in: catIds } }).toArray(),
    db
      .collection<BechedawUserDoc>("users")
      .find({ _id: { $in: sellerIds.map((id) => toIdValue(id)) } })
      .toArray()
      .catch(() => []),
    db
      .collection("reviews")
      .aggregate<{ _id: ObjectId; avg: number; count: number }>([
        {
          $match: {
            listingId: { $in: listingIds },
            moderationState: "visible",
          },
        },
        {
          $group: {
            _id: "$listingId",
            avg: { $avg: "$rating" },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray()
      .catch(() => [] as { _id: ObjectId; avg: number; count: number }[]),
  ]);
  const catMap = new Map(cats.map((c) => [String(c._id), String(c.name ?? "")]));
  const sellerMap = new Map(
    sellers.map((s) => [String(s._id), String(s.businessName ?? s.name ?? "")]),
  );
  const ratingMap = new Map(
    ratingRows.map((r) => [String(r._id), { avg: r.avg, count: r.count }]),
  );
  return docs.map((d) =>
    serialize(
      d,
      catMap.get(String(d.categoryId)),
      sellerMap.get(String(d.sellerId)),
      ratingMap.get(String(d._id)),
    ),
  );
}

function parsePage(req: Request) {
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 12) || 12));
  return { page, limit, skip: (page - 1) * limit };
}

function escapeRegex(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function assertCategoryExists(categoryId: string) {
  const cat = await getDb()
    .collection("categories")
    .findOne({ _id: new ObjectId(categoryId) });
  if (!cat) throw ApiError.validation("Category does not exist");
  return cat;
}

export function createListingsRouter(): Router {
  const router = Router();
  const col = () => getDb().collection<ListingDoc>("listings");

  // Wishlist listings by ids (public shapes; safe for the saved-later view)
  router.get("/wishlist", async (req: Request, res: Response) => {
    const rawIds = Array.isArray(req.query.ids)
      ? (req.query.ids as string[])
      : typeof req.query.ids === "string" && req.query.ids
        ? [req.query.ids]
        : [];
    const ids = rawIds
      .filter((id) => ObjectId.isValid(id))
      .map((id) => new ObjectId(id));
    if (ids.length === 0) {
      res.json({ success: true, data: [] });
      return;
    }
    const rows = await col()
      .find({ _id: { $in: ids }, status: "approved" })
      .limit(50)
      .toArray();
    res.json({ success: true, data: await enrich(rows) });
  });

  // ---- Public browse/search ----
  router.get("/", async (req: Request, res: Response) => {
    const { page, limit, skip } = parsePage(req);
    const match: Record<string, unknown> = { status: "approved" };

    if (typeof req.query.q === "string" && req.query.q.trim()) {
      const rx = new RegExp(escapeRegex(req.query.q.trim()), "i");
      match.$or = [{ title: rx }, { description: rx }];
    }
    if (typeof req.query.category === "string" && req.query.category) {
      if (!ObjectId.isValid(req.query.category)) {
        throw ApiError.validation("Invalid category filter");
      }
      match.categoryId = new ObjectId(req.query.category);
    }
    if (typeof req.query.condition === "string" && req.query.condition) {
      if (!(CONDITIONS as readonly string[]).includes(req.query.condition)) {
        throw ApiError.validation("Invalid condition filter");
      }
      match.condition = req.query.condition;
    }
    if (typeof req.query.location === "string" && req.query.location.trim()) {
      match.location = new RegExp(escapeRegex(req.query.location.trim()), "i");
    }
    if (req.query.featured === "true") {
      match.isFeatured = true;
    }
    const expr: unknown[] = [];
    let minPrice: number | undefined;
    let maxPrice: number | undefined;
    if (req.query.minPrice !== undefined) {
      minPrice = Number(req.query.minPrice);
      if (!Number.isFinite(minPrice) || minPrice < 0) throw ApiError.validation("Invalid minPrice");
      expr.push({ $gte: [{ $toDouble: "$price" }, minPrice] });
    }
    if (req.query.maxPrice !== undefined) {
      maxPrice = Number(req.query.maxPrice);
      if (!Number.isFinite(maxPrice) || maxPrice < 0) throw ApiError.validation("Invalid maxPrice");
      expr.push({ $lte: [{ $toDouble: "$price" }, maxPrice] });
    }
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
      throw ApiError.validation("minPrice cannot exceed maxPrice");
    }
    if (expr.length > 0) match.$expr = { $and: expr };

    const sortMap: Record<string, Record<string, 1 | -1>> = {
      newest: { createdAt: -1 },
      oldest: { createdAt: 1 },
      price_asc: { priceNum: 1 },
      price_desc: { priceNum: -1 },
      popular: { views: -1 },
    };
    const sortKey = typeof req.query.sort === "string" ? req.query.sort : "newest";
    const sort = sortMap[sortKey];
    if (!sort) throw ApiError.validation("Invalid sort. Use newest, oldest, price_asc, price_desc or popular");

    const [result] = await col()
      .aggregate<{ data: ListingDoc[]; total: { count: number }[] }>([
        { $match: match },
        { $addFields: { priceNum: { $toDouble: "$price" } } },
        { $sort: sort },
        {
          $facet: {
            data: [{ $skip: skip }, { $limit: limit }],
            total: [{ $count: "count" }],
          },
        },
      ])
      .toArray();
    const total = result?.total?.[0]?.count ?? 0;
    const data = await enrich(result?.data ?? []);
    res.json({
      success: true,
      data,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  });

  // ---- Seller's own listings ----
  router.get("/seller/listings", requireAuth, requireApprovedSeller, async (req: Request, res: Response) => {
    const { page, limit, skip } = parsePage(req);
    const filter: Record<string, unknown> = { sellerId: req.actor!.id };
    if (typeof req.query.status === "string" && req.query.status) {
      if (!(STATUSES as readonly string[]).includes(req.query.status)) {
        throw ApiError.validation("Invalid status filter");
      }
      filter.status = req.query.status;
    } else {
      // Default own-list view hides removed listings (still queryable via ?status=removed).
      filter.status = { $ne: "removed" };
    }
    const [total, rows] = await Promise.all([
      col().countDocuments(filter),
      col().find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
    ]);
    res.json({
      success: true,
      data: await enrich(rows),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  });

  // ---- Public detail ----
  router.get("/:id", optionalAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Listing not found");
    const doc = await col().findOne({ _id: new ObjectId(id) });
    if (!doc || doc.status !== "approved") throw ApiError.notFound("Listing not found");
    const isOwner = req.actor?.id === doc.sellerId;
    const isAdmin = req.actor?.role === "admin";
    if (!isOwner && !isAdmin) {
      await col().updateOne({ _id: doc._id }, { $inc: { views: 1 } });
      doc.views += 1;
    }
    const [enriched] = await enrich([doc]);
    res.json({ success: true, data: enriched });
  });

  // ---- Create (approved sellers) ----
  router.post("/", requireAuth, requireApprovedSeller, async (req: Request, res: Response) => {
    const parsed = listingBody.safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    const b = parsed.data;
    await assertCategoryExists(b.categoryId);
    const now = new Date();
    const doc: Omit<ListingDoc, "_id"> = {
      title: b.title,
      description: b.description,
      images: b.images,
      price: Decimal128.fromString(String(b.price)),
      currency: b.currency ?? "BDT",
      categoryId: new ObjectId(b.categoryId),
      condition: b.condition,
      location: b.location,
      sellerId: req.actor!.id,
      status: "pending",
      isFeatured: false,
      views: 0,
      rejectionReason: null,
      removedReason: null,
      reservation: null,
      createdAt: now,
      updatedAt: now,
    };
    const inserted = await col().insertOne(doc as ListingDoc);
    const saved = await col().findOne({ _id: inserted.insertedId });
    const [data] = await enrich(saved ? [saved] : []);
    res.status(201).json({ success: true, data });
  });

  const loadOwned = async (req: Request): Promise<ListingDoc> => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Listing not found");
    const doc = await col().findOne({ _id: new ObjectId(id) });
    if (!doc) throw ApiError.notFound("Listing not found");
    if (doc.sellerId !== req.actor!.id) throw ApiError.forbidden();
    return doc;
  };

  // ---- Edit own ----
  router.patch("/:id", requireAuth, requireApprovedSeller, async (req: Request, res: Response) => {
    const doc = await loadOwned(req);
    if (doc.status === "sold" || doc.status === "removed") {
      throw ApiError.conflict("This listing can no longer be edited");
    }
    const parsed = listingBody.partial().safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    const b = parsed.data;
    if (b.categoryId) await assertCategoryExists(b.categoryId);

    const priceOrCategoryChange = b.price !== undefined || b.categoryId !== undefined;
    if (priceOrCategoryChange && doc.status === "approved") {
      const activeOrders = await getDb().collection("orders").countDocuments({
        listingId: doc._id,
        status: { $in: ["confirmed", "shipped", "delivered"] },
      });
      if (activeOrders > 0) {
        throw ApiError.conflict(
          "This listing has confirmed orders — price and category are locked",
        );
      }
    }

    const set: Record<string, unknown> = { updatedAt: new Date() };
    if (b.title !== undefined) set.title = b.title;
    if (b.description !== undefined) set.description = b.description;
    if (b.images !== undefined) set.images = b.images;
    if (b.price !== undefined) set.price = Decimal128.fromString(String(b.price));
    if (b.currency !== undefined) set.currency = b.currency;
    if (b.categoryId !== undefined) set.categoryId = new ObjectId(b.categoryId);
    if (b.condition !== undefined) set.condition = b.condition;
    if (b.location !== undefined) set.location = b.location;
    // Editing an approved listing sends it back for re-moderation;
    // editing a rejected listing resubmits it.
    if (doc.status === "approved" || doc.status === "rejected") {
      set.status = "pending";
      set.rejectionReason = null;
    }
    await col().updateOne({ _id: doc._id }, { $set: set });
    const saved = await col().findOne({ _id: doc._id });
    const [data] = await enrich(saved ? [saved] : []);
    res.json({ success: true, data });
  });

  // ---- Delete own (soft remove) ----
  router.delete("/:id", requireAuth, requireApprovedSeller, async (req: Request, res: Response) => {
    const doc = await loadOwned(req);
    await col().updateOne(
      { _id: doc._id },
      { $set: { status: "removed", updatedAt: new Date() } },
    );
    res.json({ success: true, data: { id: String(doc._id), status: "removed" } });
  });

  return router;
}

/** Admin listing moderation routes mounted at /api/v1/admin/listings. */
export function createAdminListingsRouter(): Router {
  const router = Router();
  const col = () => getDb().collection<ListingDoc>("listings");
  router.use(requireAuth, requireRole("admin"));

  router.get("/", async (req: Request, res: Response) => {
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20) || 20));
    const filter: Record<string, unknown> = {};
    if (typeof req.query.status === "string" && req.query.status) {
      if (!(STATUSES as readonly string[]).includes(req.query.status)) {
        throw ApiError.validation("Invalid status filter");
      }
      filter.status = req.query.status;
    }
    if (typeof req.query.q === "string" && req.query.q.trim()) {
      filter.title = new RegExp(escapeRegex(req.query.q.trim()), "i");
    }
    const [total, rows] = await Promise.all([
      col().countDocuments(filter),
      col().find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).toArray(),
    ]);
    res.json({
      success: true,
      data: await enrich(rows),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  });

  const loadOne = async (idParam: string): Promise<ListingDoc> => {
    if (!ObjectId.isValid(idParam)) throw ApiError.notFound("Listing not found");
    const doc = await col().findOne({ _id: new ObjectId(idParam) });
    if (!doc) throw ApiError.notFound("Listing not found");
    return doc;
  };

  router.post("/:id/approve", async (req: Request, res: Response) => {
    const doc = await loadOne(String(req.params.id ?? ""));
    if (doc.status !== "pending") throw ApiError.conflict("Only pending listings can be approved");
    await col().updateOne(
      { _id: doc._id },
      { $set: { status: "approved", rejectionReason: null, updatedAt: new Date() } },
    );
    await notifyUser(
      doc.sellerId,
      "listing_moderation",
      "Listing approved",
      `"${doc.title}" is now live in the marketplace.`,
      "/dashboard/seller/listings",
    );
    res.json({ success: true, data: { id: String(doc._id), status: "approved" } });
  });

  router.post("/:id/reject", async (req: Request, res: Response) => {
    const doc = await loadOne(String(req.params.id ?? ""));
    const reason = typeof req.body?.reason === "string" ? req.body.reason.trim() : "";
    if (!reason) throw ApiError.validation("A rejection reason is required");
    if (doc.status !== "pending") throw ApiError.conflict("Only pending listings can be rejected");
    await col().updateOne(
      { _id: doc._id },
      { $set: { status: "rejected", rejectionReason: reason, updatedAt: new Date() } },
    );
    await notifyUser(
      doc.sellerId,
      "listing_moderation",
      "Listing rejected",
      `"${doc.title}" was rejected. Reason: ${reason}`,
      "/dashboard/seller/listings",
    );
    res.json({ success: true, data: { id: String(doc._id), status: "rejected" } });
  });

  router.post("/:id/remove", async (req: Request, res: Response) => {
    const doc = await loadOne(String(req.params.id ?? ""));
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : null;
    await col().updateOne(
      { _id: doc._id },
      { $set: { status: "removed", removedReason: reason, updatedAt: new Date() } },
    );
    await notifyUser(
      doc.sellerId,
      "listing_moderation",
      "Listing removed",
      `"${doc.title}" was removed by an admin.${reason ? ` Reason: ${reason}` : ""}`,
      "/dashboard/seller/listings",
    );
    res.json({ success: true, data: { id: String(doc._id), status: "removed" } });
  });

  const setFeatured = (featured: boolean) => async (req: Request, res: Response) => {
    const doc = await loadOne(String(req.params.id ?? ""));
    await col().updateOne({ _id: doc._id }, { $set: { isFeatured: featured, updatedAt: new Date() } });
    res.json({ success: true, data: { id: String(doc._id), isFeatured: featured } });
  };
  router.post("/:id/feature", setFeatured(true));
  router.post("/:id/unfeature", setFeatured(false));

  return router;
}
