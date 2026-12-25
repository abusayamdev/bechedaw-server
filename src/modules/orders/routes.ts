import { Router, type Request, type Response } from "express";
import { Decimal128, ObjectId } from "mongodb";
import { z } from "zod";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { logger } from "../../shared/logger.js";
import { requireAuth, requireRole, type BechedawUserDoc } from "../auth/actor.js";

/**
 * Orders. A purchase claims a listing atomically (single-unit items can
 * never be oversold): the claim is a conditional update that only wins
 * when the listing is approved and unclaimed. The order stores a price
 * snapshot at creation so later listing edits never change history.
 * Payment sets status confirmed/paid via the payments module.
 */
const RESERVATION_TTL_MS = 15 * 60 * 1000;

interface ListingDoc {
  _id: ObjectId;
  title: string;
  images?: string[];
  price: Decimal128;
  currency?: string;
  sellerId: string;
  status: string;
  reservation?: { orderId: ObjectId; expiresAt: Date } | null;
}

interface OrderDoc {
  _id: ObjectId;
  buyerId: string;
  sellerId: string;
  listingId: ObjectId;
  amount: Decimal128;
  currency: string;
  listingTitleSnapshot: string;
  listingImageSnapshot: string | null;
  shippingAddress: {
    fullName: string;
    phone: string;
    addressLine: string;
    city: string;
    postalCode?: string;
    notes?: string;
  };
  status: string;
  paymentStatus: string;
  shippedAt?: Date | null;
  deliveredAt?: Date | null;
  cancelledAt?: Date | null;
  refundedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const orderStatuses = ["pending", "confirmed", "shipped", "delivered", "cancelled", "refunded"];

const createBody = z.strictObject({
  listingId: z.string().refine((v) => ObjectId.isValid(v), "Invalid listing"),
  shippingAddress: z.strictObject({
    fullName: z.string().trim().min(1).max(100),
    phone: z.string().trim().min(1).max(30),
    addressLine: z.string().trim().min(1).max(300),
    city: z.string().trim().min(1).max(100),
    postalCode: z.string().trim().max(20).optional(),
    notes: z.string().trim().max(500).optional(),
  }),
});

function serializeOrder(
  doc: OrderDoc & { buyerName?: string; sellerName?: string; listingTitle?: string },
) {
  return {
    _id: String(doc._id),
    buyerId: doc.buyerId,
    sellerId: doc.sellerId,
    listingId: String(doc.listingId),
    amount: Number(doc.amount.toString()),
    currency: doc.currency,
    listingTitleSnapshot: doc.listingTitleSnapshot,
    listingImageSnapshot: doc.listingImageSnapshot,
    shippingAddress: doc.shippingAddress,
    status: doc.status,
    paymentStatus: doc.paymentStatus,
    shippedAt: doc.shippedAt ?? null,
    deliveredAt: doc.deliveredAt ?? null,
    cancelledAt: doc.cancelledAt ?? null,
    refundedAt: doc.refundedAt ?? null,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    buyerName: doc.buyerName ?? null,
    sellerName: doc.sellerName ?? null,
    listingTitle: doc.listingTitle ?? null,
  };
}

async function namesFor(ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map<string, string>();
  const rows = await getDb()
    .collection<BechedawUserDoc>("users")
    .find({ _id: { $in: unique.map((id) => (ObjectId.isValid(id) ? new ObjectId(id) : id)) } })
    .toArray()
    .catch(() => []);
  const map = new Map<string, string>();
  for (const r of rows) {
    map.set(String(r._id), String(r.name ?? r.email ?? ""));
  }
  return map;
}

async function loadOrder(idParam: string): Promise<OrderDoc> {
  if (!ObjectId.isValid(idParam)) throw ApiError.notFound("Order not found");
  const doc = await getDb()
    .collection<OrderDoc>("orders")
    .findOne({ _id: new ObjectId(idParam) });
  if (!doc) throw ApiError.notFound("Order not found");
  return doc;
}

export function createOrdersRouter(): Router {
  const router = Router();

  // Create an order: atomic claim + snapshot (never trusts client amount/seller)
  router.post("/", requireAuth, async (req: Request, res: Response) => {
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    const listingId = new ObjectId(parsed.data.listingId);
    const listings = getDb().collection<ListingDoc>("listings");

    const listing = await listings.findOne({ _id: listingId });
    if (!listing || listing.status !== "approved") {
      throw ApiError.conflict("This listing is not available for purchase");
    }
    if (listing.sellerId === req.actor!.id) {
      throw ApiError.business("You cannot buy your own listing");
    }
    const now = new Date();
    const expired = listing.reservation && listing.reservation.expiresAt < now;
    if (listing.reservation && !expired) {
      throw ApiError.conflict("Someone is already purchasing this listing");
    }

    const claimed = await listings.findOneAndUpdate(
      {
        _id: listingId,
        status: "approved",
        $or: [
          { reservation: null },
          { reservation: { $exists: false } },
          { "reservation.expiresAt": { $lt: now } },
        ],
      },
      {
        $set: {
          reservation: {
            orderId: new ObjectId(),
            expiresAt: new Date(now.getTime() + RESERVATION_TTL_MS),
          },
          updatedAt: now,
        },
      },
      { returnDocument: "after" },
    );
    if (!claimed) throw ApiError.conflict("Someone is already purchasing this listing");

    const orderId = (claimed as { reservation?: { orderId: ObjectId } }).reservation!.orderId;
    const doc: OrderDoc = {
      _id: orderId,
      buyerId: req.actor!.id,
      sellerId: listing.sellerId,
      listingId,
      amount: listing.price,
      currency: listing.currency ?? "BDT",
      listingTitleSnapshot: listing.title,
      listingImageSnapshot: listing.images?.[0] ?? null,
      shippingAddress: parsed.data.shippingAddress,
      status: "pending",
      paymentStatus: "unpaid",
      shippedAt: null,
      deliveredAt: null,
      cancelledAt: null,
      refundedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await getDb().collection<OrderDoc>("orders").insertOne(doc);
    } catch (err) {
      // Compensation: release the claim if the order write failed.
      await listings.updateOne(
        { _id: listingId, "reservation.orderId": orderId },
        { $set: { reservation: null } },
      ).catch(() => undefined);
      logger.error({ err }, "Order insert failed, reservation released");
      throw new ApiError(500, "INTERNAL_ERROR", "Could not create the order");
    }
    res.status(201).json({ success: true, data: serializeOrder(doc) });
  });

  // Buyer's own orders
  router.get("/me", requireAuth, async (req: Request, res: Response) => {
    const rows = await getDb()
      .collection<OrderDoc>("orders")
      .find({ buyerId: req.actor!.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
    res.json({ success: true, data: rows.map(serializeOrder) });
  });

  // Seller's sales (own listings' orders)
  router.get("/sales/me", requireAuth, async (req: Request, res: Response) => {
    const rows = await getDb()
      .collection<OrderDoc>("orders")
      .find({ sellerId: req.actor!.id })
      .sort({ createdAt: -1 })
      .limit(50)
      .toArray();
    const names = await namesFor(rows.map((r) => r.buyerId));
    res.json({
      success: true,
      data: rows.map((r) => ({
        ...serializeOrder(r),
        buyerName: names.get(r.buyerId) ?? null,
      })),
    });
  });

  // Order detail (buyer owner, seller owner, or admin)
  router.get("/:id", requireAuth, async (req: Request, res: Response) => {
    const doc = await loadOrder(String(req.params.id ?? ""));
    const isParty =
      doc.buyerId === req.actor!.id || doc.sellerId === req.actor!.id;
    if (!isParty && req.actor!.role !== "admin") throw ApiError.forbidden();
    const names = await namesFor([doc.buyerId, doc.sellerId]);
    res.json({
      success: true,
      data: {
        ...serializeOrder(doc),
        buyerName: names.get(doc.buyerId) ?? null,
        sellerName: names.get(doc.sellerId) ?? null,
      },
    });
  });

  // Seller ships: confirmed -> shipped
  router.post("/:id/ship", requireAuth, async (req: Request, res: Response) => {
    const doc = await loadOrder(String(req.params.id ?? ""));
    if (doc.sellerId !== req.actor!.id) throw ApiError.forbidden();
    if (doc.status !== "confirmed") {
      throw ApiError.conflict("Only confirmed orders can be shipped");
    }
    const now = new Date();
    await getDb().collection<OrderDoc>("orders").updateOne(
      { _id: doc._id, status: "confirmed" },
      { $set: { status: "shipped", shippedAt: now, updatedAt: now } },
    );
    res.json({ success: true, data: { id: String(doc._id), status: "shipped" } });
  });

  // Buyer confirms delivery: shipped -> delivered
  router.post("/:id/deliver", requireAuth, async (req: Request, res: Response) => {
    const doc = await loadOrder(String(req.params.id ?? ""));
    if (doc.buyerId !== req.actor!.id) throw ApiError.forbidden();
    if (doc.status !== "shipped") {
      throw ApiError.conflict("Only shipped orders can be marked delivered");
    }
    const now = new Date();
    await getDb().collection<OrderDoc>("orders").updateOne(
      { _id: doc._id, status: "shipped" },
      { $set: { status: "delivered", deliveredAt: now, updatedAt: now } },
    );
    res.json({ success: true, data: { id: String(doc._id), status: "delivered" } });
  });

  // Buyer cancels while pending (also releases the reservation)
  router.post("/:id/cancel", requireAuth, async (req: Request, res: Response) => {
    const doc = await loadOrder(String(req.params.id ?? ""));
    const isAdmin = req.actor!.role === "admin";
    if (doc.buyerId !== req.actor!.id && !isAdmin) throw ApiError.forbidden();
    const cancellable = isAdmin ? ["pending", "confirmed"] : ["pending"];
    if (!cancellable.includes(doc.status)) {
      throw ApiError.conflict("This order can no longer be cancelled");
    }
    const now = new Date();
    await getDb().collection<OrderDoc>("orders").updateOne(
      { _id: doc._id, status: { $in: cancellable } },
      { $set: { status: "cancelled", cancelledAt: now, updatedAt: now } },
    );
    await getDb().collection<ListingDoc>("listings").updateOne(
      { _id: doc.listingId, "reservation.orderId": doc._id },
      { $set: { reservation: null } },
    ).catch(() => undefined);
    res.json({ success: true, data: { id: String(doc._id), status: "cancelled" } });
  });

  return router;
}

/** Admin order oversight: list + refund (refund mechanics need the gateway). */
export function createAdminOrdersRouter(): Router {
  const router = Router();
  router.use(requireAuth, requireRole("admin"));

  router.get("/", async (req: Request, res: Response) => {
    const filter: Record<string, unknown> = {};
    if (typeof req.query.status === "string" && req.query.status) {
      if (!orderStatuses.includes(req.query.status)) throw ApiError.validation("Invalid status");
      filter.status = req.query.status;
    }
    if (typeof req.query.paymentStatus === "string" && req.query.paymentStatus) {
      filter.paymentStatus = req.query.paymentStatus;
    }
    const rows = await getDb()
      .collection<OrderDoc>("orders")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    const names = await namesFor([...rows.map((r) => r.buyerId), ...rows.map((r) => r.sellerId)]);
    res.json({
      success: true,
      data: rows.map((r) => ({
        ...serializeOrder(r),
        buyerName: names.get(r.buyerId) ?? null,
        sellerName: names.get(r.sellerId) ?? null,
      })),
    });
  });

  router.post("/:id/refund", async (_req: Request, _res: Response) => {
    const doc = await loadOrder(String(_req.params.id ?? ""));
    if (doc.paymentStatus !== "paid") {
      throw ApiError.conflict("Only paid orders can be refunded");
    }
    throw new ApiError(
      503,
      "NOT_READY",
      "Refunds need the payment gateway integration and are handled there",
    );
  });

  return router;
}
