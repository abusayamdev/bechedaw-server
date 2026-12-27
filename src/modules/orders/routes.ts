import { Router, type Request, type Response } from "express";
import { Decimal128, ObjectId } from "mongodb";
import Stripe from "stripe";
import { z } from "zod";

import { config } from "../../config/env.js";
import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { logger } from "../../shared/logger.js";
import { requireAuth, requireRole, type BechedawUserDoc } from "../auth/actor.js";
import { notifyUser } from "../../shared/notifications.js";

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
    await notifyUser(
      doc.sellerId,
      "order",
      "New order placed",
      `A buyer placed an order for "${doc.listingTitleSnapshot}". It is waiting for payment.`,
      "/dashboard/seller/sales",
    );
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

  // Seller analytics aggregated from real orders and listings
  router.get("/sales/analytics", requireAuth, async (req: Request, res: Response) => {
    const sellerId = req.actor!.id;
    const db = getDb();
    const ordersCol = db.collection<OrderDoc>("orders");
    const since = new Date();
    since.setDate(1);
    since.setHours(0, 0, 0, 0);
    since.setMonth(since.getMonth() - 5);
    const paidAndKept = {
      $and: [{ $eq: ["$paymentStatus", "paid"] }, { $ne: ["$status", "cancelled"] }],
    };

    const [totalsAgg, monthlySales, topListings, ordersByStatus, listingsByStatus] =
      await Promise.all([
        ordersCol
          .aggregate<{
            totalOrders: number;
            paidOrders: number;
            revenue: number;
            pendingShipments: number;
            delivered: number;
          }>([
            { $match: { sellerId } },
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                paidOrders: { $sum: { $cond: [paidAndKept, 1, 0] } },
                revenue: {
                  $sum: { $cond: [paidAndKept, { $toDouble: "$amount" }, 0] },
                },
                pendingShipments: {
                  $sum: { $cond: [{ $eq: ["$status", "confirmed"] }, 1, 0] },
                },
                delivered: { $sum: { $cond: [{ $eq: ["$status", "delivered"] }, 1, 0] } },
              },
            },
          ])
          .toArray(),
        ordersCol
          .aggregate<{ _id: string; revenue: number; orders: number }>([
            {
              $match: {
                sellerId,
                paymentStatus: "paid",
                status: { $ne: "cancelled" },
                createdAt: { $gte: since },
              },
            },
            {
              $group: {
                _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
                revenue: { $sum: { $toDouble: "$amount" } },
                orders: { $sum: 1 },
              },
            },
            { $sort: { _id: -1 } },
            { $limit: 6 },
          ])
          .toArray(),
        ordersCol
          .aggregate<{ title: string; orders: number; revenue: number }>([
            { $match: { sellerId } },
            {
              $group: {
                _id: "$listingTitleSnapshot",
                orders: { $sum: 1 },
                revenue: {
                  $sum: {
                    $cond: [{ $eq: ["$paymentStatus", "paid"] }, { $toDouble: "$amount" }, 0],
                  },
                },
              },
            },
            { $sort: { orders: -1, revenue: -1 } },
            { $limit: 5 },
            { $project: { _id: 0, title: "$_id", orders: 1, revenue: 1 } },
          ])
          .toArray(),
        ordersCol
          .aggregate<{ _id: string; count: number }>([
            { $match: { sellerId } },
            { $group: { _id: "$status", count: { $sum: 1 } } },
          ])
          .toArray(),
        db
          .collection<ListingDoc>("listings")
          .aggregate<{ _id: string; count: number }>([
            { $match: { sellerId } },
            { $group: { _id: "$status", count: { $sum: 1 } } },
          ])
          .toArray()
          .catch(() => [] as { _id: string; count: number }[]),
      ]);

    const t = totalsAgg[0];
    res.json({
      success: true,
      data: {
        totals: {
          totalOrders: t?.totalOrders ?? 0,
          paidOrders: t?.paidOrders ?? 0,
          revenue: t?.revenue ?? 0,
          pendingShipments: t?.pendingShipments ?? 0,
          delivered: t?.delivered ?? 0,
        },
        ordersByStatus: Object.fromEntries(
          ordersByStatus.map((r) => [String(r._id), r.count]),
        ),
        listingsByStatus: Object.fromEntries(
          listingsByStatus.map((r) => [String(r._id), r.count]),
        ),
        monthlySales: monthlySales.reverse(),
        topListings,
      },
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
    await notifyUser(
      doc.buyerId,
      "order",
      "Order shipped",
      `Your order for "${doc.listingTitleSnapshot}" has been shipped.`,
      `/dashboard/orders/${doc._id}`,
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
    await notifyUser(
      doc.sellerId,
      "order",
      "Order delivered",
      `The buyer confirmed delivery of "${doc.listingTitleSnapshot}".`,
      `/dashboard/orders/${doc._id}`,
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
    await notifyUser(
      doc.sellerId,
      "order",
      "Order cancelled",
      `The order for "${doc.listingTitleSnapshot}" was cancelled.`,
      `/dashboard/orders/${doc._id}`,
    );
    if (isAdmin) {
      await notifyUser(
        doc.buyerId,
        "order",
        "Order cancelled",
        `Your order for "${doc.listingTitleSnapshot}" was cancelled by an admin.`,
        `/dashboard/orders/${doc._id}`,
      );
    }
    res.json({ success: true, data: { id: String(doc._id), status: "cancelled" } });
  });

  return router;
}

/** Admin order oversight: list + refund (refund mechanics need the gateway). */
export function createAdminOrdersRouter(): Router {
  const router = Router();
  router.use(requireAuth, requireRole("admin"));

  router.get("/", async (req: Request, res: Response) => {
    const match: Record<string, unknown> = {};
    if (typeof req.query.status === "string" && req.query.status) {
      if (!orderStatuses.includes(req.query.status)) throw ApiError.validation("Invalid status");
      match.status = req.query.status;
    }
    if (typeof req.query.paymentStatus === "string" && req.query.paymentStatus) {
      match.paymentStatus = req.query.paymentStatus;
    }
    const dateRange: Record<string, Date> = {};
    if (typeof req.query.from === "string" && req.query.from) {
      const from = new Date(req.query.from);
      if (!Number.isNaN(from.getTime())) dateRange.$gte = from;
    }
    if (typeof req.query.to === "string" && req.query.to) {
      const to = new Date(req.query.to);
      if (!Number.isNaN(to.getTime())) {
        to.setHours(23, 59, 59, 999);
        dateRange.$lte = to;
      }
    }
    if (Object.keys(dateRange).length > 0) match.createdAt = dateRange;

    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const pipeline: Record<string, unknown>[] = [{ $match: match }];
    if (search) {
      pipeline.push(
        {
          $lookup: {
            from: "users",
            let: { bid: "$buyerId" },
            pipeline: [
              { $match: { $expr: { $eq: [{ $toString: "$_id" }, "$$bid"] } } },
              { $project: { name: 1 } },
            ],
            as: "buyerUser",
          },
        },
        {
          $lookup: {
            from: "users",
            let: { sid: "$sellerId" },
            pipeline: [
              { $match: { $expr: { $eq: [{ $toString: "$_id" }, "$$sid"] } } },
              { $project: { name: 1 } },
            ],
            as: "sellerUser",
          },
        },
        {
          $match: {
            $or: [
              { listingTitleSnapshot: rx },
              { "buyerUser.name": rx },
              { "sellerUser.name": rx },
              ...(ObjectId.isValid(search) ? [{ _id: new ObjectId(search) }] : []),
            ],
          },
        },
      );
    }
    pipeline.push({ $sort: { createdAt: -1 } }, { $limit: 100 });

    const rows = await getDb()
      .collection<OrderDoc>("orders")
      .aggregate<OrderDoc>(pipeline)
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

  // Refund a paid order. When the payment went through Stripe and the
  // gateway is configured, the refund is issued there first; our records
  // are only updated after Stripe accepts it. Without gateway credentials
  // (or for payments with no Stripe payment intent) the refund is recorded
  // in our ledger and the item is put back on sale.
  router.post("/:id/refund", async (req: Request, res: Response) => {
    const doc = await loadOrder(String(req.params.id ?? ""));
    if (doc.paymentStatus === "refunded" || doc.status === "refunded") {
      throw ApiError.conflict("This order is already refunded");
    }
    if (doc.paymentStatus !== "paid") {
      throw ApiError.conflict("Only paid orders can be refunded");
    }

    const paidPayment = await getDb()
      .collection<{ stripePaymentIntentId?: string | null; gatewayTransactionId?: string | null; transactionId?: string }>("payments")
      .findOne({ orderId: doc._id, status: "paid" });
    const paymentIntentId =
      paidPayment?.stripePaymentIntentId ??
      (paidPayment?.gatewayTransactionId?.startsWith("pi_")
        ? paidPayment.gatewayTransactionId
        : null);

    if (config.stripeSecretKey && paymentIntentId) {
      try {
        const stripe = new Stripe(config.stripeSecretKey);
        await stripe.refunds.create(
          {
            payment_intent: paymentIntentId,
            metadata: { orderId: String(doc._id), transactionId: paidPayment?.transactionId ?? "" },
          },
          { idempotencyKey: `refund-${doc._id}` },
        );
      } catch (err) {
        logger.error({ err }, "Stripe refund failed");
        throw new ApiError(
          502,
          "PAYMENT_VERIFICATION_FAILED",
          "The refund could not be completed with the gateway. Please try again.",
        );
      }
    }

    const now = new Date();
    const updated = await getDb()
      .collection<OrderDoc>("orders")
      .findOneAndUpdate(
        { _id: doc._id, paymentStatus: "paid" },
        {
          $set: {
            status: "refunded",
            paymentStatus: "refunded",
            refundedAt: now,
            updatedAt: now,
          },
        },
        { returnDocument: "after" },
      );
    if (!updated) throw ApiError.conflict("This order can no longer be refunded");
    await getDb()
      .collection("payments")
      .updateMany(
        { orderId: doc._id, status: "paid" },
        { $set: { status: "refunded", updatedAt: now } },
      )
      .catch(() => undefined);
    await getDb()
      .collection<ListingDoc>("listings")
      .updateOne(
        { _id: doc.listingId, status: "sold" },
        { $set: { status: "approved", reservation: null, updatedAt: now } },
      )
      .catch(() => undefined);
    res.json({ success: true, data: serializeOrder(updated) });
  });

  return router;
}
