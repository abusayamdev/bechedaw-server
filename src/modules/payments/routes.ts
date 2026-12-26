import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { Decimal128, MongoServerError, ObjectId } from "mongodb";
import { z } from "zod";

import { config } from "../../config/env.js";
import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { logger } from "../../shared/logger.js";
import { requireAuth, requireRole, type BechedawUserDoc } from "../auth/actor.js";

/**
 * Payments via SSLCommerz (sandbox by default). Every attempt gets a
 * unique internal transactionId (idempotency key). The gateway callback
 * is verified server-side against the SSLCommerz validation API and the
 * amount is re-read from the database — client values are never trusted.
 * Only a verified VALID callback moves payment to paid and order to
 * confirmed; replays are no-ops because the transition is conditional
 * on the attempt still being pending.
 */
interface PaymentDoc {
  _id: ObjectId;
  orderId: ObjectId;
  transactionId: string;
  gatewayTransactionId?: string | null;
  redirectUrl?: string | null;
  amount: Decimal128;
  currency: string;
  method: string;
  status: "pending" | "paid" | "failed" | "refunded";
  gatewayResponse?: Record<string, unknown> | null;
  failureReason?: string | null;
  paidAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface OrderDoc {
  _id: ObjectId;
  buyerId: string;
  sellerId: string;
  listingId: ObjectId;
  amount: Decimal128;
  currency?: string;
  status: string;
  paymentStatus: string;
}

interface ListingDoc {
  _id: ObjectId;
  status: string;
  reservation?: { orderId: ObjectId; expiresAt: Date } | null;
}

const checkoutBody = z.strictObject({
  orderId: z.string().refine((v) => ObjectId.isValid(v), "Invalid order"),
  idempotencyKey: z.string().trim().max(100).optional(),
});

let indexesReady: Promise<void> | null = null;

/** Unique transaction ids and at most one pending attempt per order. */
function ensurePaymentIndexes(): Promise<void> {
  if (!indexesReady) {
    const col = getDb().collection<PaymentDoc>("payments");
    indexesReady = Promise.all([
      col.createIndex({ transactionId: 1 }, { unique: true }),
      col.createIndex(
        { orderId: 1 },
        {
          unique: true,
          partialFilterExpression: { status: "pending" },
          name: "one_pending_payment_per_order",
        },
      ),
    ])
      .then(() => undefined)
      .catch((err) => {
        indexesReady = null;
        throw err;
      });
  }
  return indexesReady;
}

function sslBase(): string {
  return config.sslcommerzSandbox
    ? "https://sandbox.sslcommerz.com"
    : "https://securepay.sslcommerz.com";
}

interface SslInitResponse {
  status?: string;
  failedreason?: string;
  GatewayPageURL?: string;
  sessionkey?: string;
  tran_id?: string;
}

async function sslInit(payload: Record<string, string>): Promise<SslInitResponse> {
  const res = await fetch(`${sslBase()}/gwprocess/v4/api.php`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(payload),
  });
  return (await res.json().catch(() => ({}))) as SslInitResponse;
}

interface SslValidateResponse {
  status?: string;
  tran_id?: string;
  val_id?: string;
  currency?: string;
  amount?: string;
  store_amount?: string;
  bank_tran_id?: string;
  card_type?: string;
}

async function sslValidate(valId: string): Promise<SslValidateResponse> {
  const params = new URLSearchParams({
    val_id: valId,
    store_id: config.sslcommerzStoreId ?? "",
    store_passwd: config.sslcommerzStorePassword ?? "",
    format: "json",
  });
  const res = await fetch(`${sslBase()}/validator/api/validationserverAPI.php?${params}`);
  return (await res.json().catch(() => ({}))) as SslValidateResponse;
}

type CallbackOutcome = "paid" | "failed" | "already-processed" | "not-found" | "invalid";

/**
 * Shared by the IPN callback and the browser return URLs. Safe to call
 * more than once for the same transaction.
 */
async function processGatewayCallback(
  body: Record<string, unknown>,
): Promise<{ outcome: CallbackOutcome; orderId: string }> {
  const col = () => getDb().collection<PaymentDoc>("payments");
  const valId = String(body.val_id ?? "");
  const status = String(body.status ?? "");
  const tranId = String(body.tran_id ?? "");
  if (!tranId) return { outcome: "invalid", orderId: "" };

  const payment = await col().findOne({ transactionId: tranId });
  if (!payment) return { outcome: "not-found", orderId: "" };
  const orderId = String(payment.orderId);
  if (payment.status !== "pending") {
    // Replay: acknowledge without changing anything.
    return { outcome: payment.status === "paid" ? "already-processed" : "failed", orderId };
  }
  if (!valId) return { outcome: "invalid", orderId };

  let verified = false;
  let meta: Record<string, unknown> = { val_id: valId, status };
  try {
    const validation = await sslValidate(valId);
    meta = { ...meta, ...(validation as Record<string, unknown>) };
    verified =
      (validation.status === "VALID" || validation.status === "VALIDATED") &&
      (!validation.tran_id || validation.tran_id === tranId);
  } catch (err) {
    logger.warn({ err }, "SSLCommerz validation API failed");
  }

  const failPayment = async (reason: string, response: Record<string, unknown> = meta) => {
    await col().updateOne(
      { _id: payment._id, status: "pending" },
      { $set: { status: "failed", failureReason: reason, gatewayResponse: response, updatedAt: new Date() } },
    );
    await getDb()
      .collection<OrderDoc>("orders")
      .updateOne(
        { _id: payment.orderId, status: "pending", paymentStatus: { $ne: "paid" } },
        { $set: { paymentStatus: "failed", updatedAt: new Date() } },
      )
      .catch(() => undefined);
    return { outcome: "failed" as const, orderId };
  };

  if (!verified || status === "FAILED" || status === "CANCELLED") {
    return failPayment(
      status === "CANCELLED" ? "Payment cancelled by buyer" : "Gateway did not confirm the payment",
    );
  }

  // Amount double-check against the database order total.
  const order = await getDb().collection<OrderDoc>("orders").findOne({ _id: payment.orderId });
  if (!order || order.status === "cancelled" || order.status === "refunded") {
    return failPayment("Order is no longer payable");
  }
  const expected = Number(order.amount.toString());
  const received = Number(meta.amount ?? body.amount ?? 0);
  if (!Number.isFinite(received) || Math.abs(received - expected) > 0.01) {
    return failPayment("Amount mismatch");
  }

  const now = new Date();
  // Conditional transition: only a pending attempt can become paid.
  const updated = await col().updateOne(
    { _id: payment._id, status: "pending" },
    {
      $set: {
        status: "paid",
        gatewayTransactionId: valId,
        gatewayResponse: meta,
        failureReason: null,
        paidAt: now,
        updatedAt: now,
      },
    },
  );
  if (updated.matchedCount === 0) {
    return { outcome: "already-processed", orderId };
  }
  await getDb().collection<OrderDoc>("orders").updateOne(
    { _id: order._id, paymentStatus: { $ne: "paid" } },
    { $set: { paymentStatus: "paid", status: "confirmed", updatedAt: now } },
  );
  // Single-unit item is sold; reservation is cleared.
  await getDb().collection<ListingDoc>("listings").updateOne(
    { _id: order.listingId },
    { $set: { status: "sold", reservation: null, updatedAt: now } },
  );
  return { outcome: "paid", orderId };
}

function clientOrderUrl(orderId: string, outcome: string): string {
  const origin = config.clientOrigin ?? "http://localhost:3000";
  return `${origin}/dashboard/user/orders/${orderId}?payment=${outcome}`;
}

export function createPaymentsRouter(): Router {
  const router = Router();
  const col = () => getDb().collection<PaymentDoc>("payments");

  // Initiate checkout for a valid, unpaid, non-cancelled order.
  router.post("/checkout", requireAuth, async (req: Request, res: Response) => {
    if (!config.sslcommerzStoreId || !config.sslcommerzStorePassword) {
      throw new ApiError(
        503,
        "NOT_READY",
        "The payment gateway is not configured on the server yet",
      );
    }
    const parsed = checkoutBody.safeParse(req.body);
    if (!parsed.success) throw ApiError.validation("Invalid request");
    await ensurePaymentIndexes();

    const orderId = new ObjectId(parsed.data.orderId);
    const order = await getDb().collection<OrderDoc>("orders").findOne({ _id: orderId });
    if (!order) throw ApiError.notFound("Order not found");
    if (order.buyerId !== req.actor!.id) throw ApiError.forbidden();
    if (order.status === "cancelled" || order.status === "refunded") {
      throw ApiError.conflict("This order can no longer be paid");
    }
    if (order.paymentStatus === "paid") {
      throw ApiError.conflict("This order is already paid");
    }

    const existing = parsed.data.idempotencyKey
      ? await col().findOne({ transactionId: parsed.data.idempotencyKey })
      : await col().findOne({ orderId, status: "pending" });
    if (existing) {
      if (existing.orderId.equals(orderId) && existing.redirectUrl) {
        res.json({
          success: true,
          data: {
            paymentId: String(existing._id),
            transactionId: existing.transactionId,
            redirectUrl: existing.redirectUrl,
          },
        });
        return;
      }
      throw ApiError.conflict(
        "A payment is already in progress for this order. Please finish it or try again shortly.",
      );
    }

    const transactionId = parsed.data.idempotencyKey ?? `TXN-${randomUUID()}`;
    const amount = Number(order.amount.toString());
    const now = new Date();
    const payment: PaymentDoc = {
      _id: new ObjectId(),
      orderId,
      transactionId,
      gatewayTransactionId: null,
      redirectUrl: null,
      amount: order.amount,
      currency: order.currency ?? "BDT",
      method: "sslcommerz",
      status: "pending",
      gatewayResponse: null,
      failureReason: null,
      paidAt: null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await col().insertOne(payment);
    } catch (err) {
      if (err instanceof MongoServerError && err.code === 11000) {
        throw ApiError.conflict(
          "A payment is already in progress for this order. Please finish it or try again shortly.",
        );
      }
      throw err;
    }

    const publicBase = config.betterAuthUrl ?? `http://localhost:${config.port}`;
    const payload: Record<string, string> = {
      store_id: config.sslcommerzStoreId,
      store_passwd: config.sslcommerzStorePassword,
      total_amount: String(amount),
      currency: order.currency ?? "BDT",
      tran_id: transactionId,
      success_url: `${publicBase}/api/v1/payments/return/success`,
      fail_url: `${publicBase}/api/v1/payments/return/fail`,
      cancel_url: `${publicBase}/api/v1/payments/return/cancel`,
      ipn_url: `${publicBase}/api/v1/payments/callback`,
      cus_name: req.actor!.name || "Customer",
      cus_email: req.actor!.email || "",
      shipping_method: "NO",
      product_name: "Bechedaw order",
      product_category: "General",
      product_profile: "general",
    };
    let init: SslInitResponse;
    try {
      init = await sslInit(payload);
    } catch (err) {
      logger.error({ err }, "SSLCommerz session init failed");
      await col().updateOne(
        { _id: payment._id, status: "pending" },
        {
          $set: {
            status: "failed",
            failureReason: "Could not reach the payment gateway",
            updatedAt: new Date(),
          },
        },
      );
      throw new ApiError(502, "PAYMENT_VERIFICATION_FAILED", "Could not reach the payment gateway. Please try again.");
    }
    if (init.status !== "SUCCESS" || !init.GatewayPageURL) {
      await col().updateOne(
        { _id: payment._id, status: "pending" },
        {
          $set: {
            status: "failed",
            failureReason: init.failedreason ?? "Gateway did not accept the payment",
            gatewayResponse: { ...init },
            updatedAt: new Date(),
          },
        },
      );
      throw ApiError.business(
        init.failedreason ?? "The payment gateway rejected this transaction",
      );
    }
    await col().updateOne(
      { _id: payment._id },
      { $set: { redirectUrl: init.GatewayPageURL, updatedAt: new Date() } },
    );

    res.status(201).json({
      success: true,
      data: {
        paymentId: String(payment._id),
        transactionId,
        redirectUrl: init.GatewayPageURL,
      },
    });
  });

  // IPN callback: SSLCommerz posts a form here. Server-side validation
  // against the SSLCommerz API decides the outcome — never the client.
  router.post("/callback", async (req: Request, res: Response) => {
    const result = await processGatewayCallback((req.body ?? {}) as Record<string, unknown>);
    if (result.outcome === "invalid" || result.outcome === "not-found") {
      res.status(400).json({
        success: false,
        error: { code: "VALIDATION_ERROR", message: "Invalid callback" },
      });
      return;
    }
    res.json({ success: true, data: { status: result.outcome } });
  });

  // Browser return after the gateway: SSLCommerz posts the same fields
  // here (success/fail/cancel), verify them and send the buyer back to
  // their order page.
  const handleReturn = async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const tranId = String(body.tran_id ?? req.query.tran_id ?? "");
    let orderId = "";
    let outcome = String(req.params.outcome ?? "fail");
    if (body.val_id && tranId) {
      const result = await processGatewayCallback(body);
      orderId = result.orderId;
      if (result.outcome === "paid" || result.outcome === "already-processed") outcome = "success";
      else if (req.params.outcome === "cancel") outcome = "cancel";
      else outcome = "fail";
    } else if (tranId) {
      const payment = await col().findOne({ transactionId: tranId }).catch(() => null);
      orderId = payment ? String(payment.orderId) : "";
      if (payment?.status === "paid") outcome = "success";
      else {
        if (payment?.status === "pending") {
          // No validation id on fail/cancel returns: release the pending
          // attempt so the buyer can retry.
          await col().updateOne(
            { _id: payment._id, status: "pending" },
            {
              $set: {
                status: "failed",
                failureReason:
                  String(body.status ?? "") === "CANCELLED"
                    ? "Payment cancelled by buyer"
                    : "Payment was not completed",
                gatewayResponse: { ...body },
                updatedAt: new Date(),
              },
            },
          );
          await getDb()
            .collection<OrderDoc>("orders")
            .updateOne(
              { _id: payment.orderId, status: "pending", paymentStatus: { $ne: "paid" } },
              { $set: { paymentStatus: "failed", updatedAt: new Date() } },
            )
            .catch(() => undefined);
        }
        outcome = req.params.outcome === "cancel" ? "cancel" : "fail";
      }
    }
    res.redirect(orderId ? clientOrderUrl(orderId, outcome) : `${config.clientOrigin ?? "http://localhost:3000"}/dashboard/user/orders?payment=${outcome}`);
  };
  router.post("/return/:outcome", handleReturn);
  router.get("/return/:outcome", handleReturn);

  // Buyer's own payment history.
  router.get("/me", requireAuth, async (req: Request, res: Response) => {
    const orders = await getDb()
      .collection<OrderDoc>("orders")
      .find({ buyerId: req.actor!.id })
      .toArray();
    const ids = orders.map((o) => o._id);
    if (ids.length === 0) {
      res.json({ success: true, data: [] });
      return;
    }
    const rows = await col().find({ orderId: { $in: ids } }).sort({ createdAt: -1 }).limit(50).toArray();
    res.json({
      success: true,
      data: rows.map((p) => ({
        _id: String(p._id),
        orderId: String(p.orderId),
        transactionId: p.transactionId,
        amount: Number(p.amount.toString()),
        currency: p.currency,
        method: p.method,
        status: p.status,
        paidAt: p.paidAt ?? null,
        createdAt: p.createdAt,
      })),
    });
  });

  return router;
}

/** Admin transactions overview. */
export function createAdminPaymentsRouter(): Router {
  const router = Router();
  router.use(requireAuth, requireRole("admin"));

  router.get("/", async (req: Request, res: Response) => {
    const filter: Record<string, unknown> = {};
    if (typeof req.query.status === "string" && req.query.status) {
      filter.status = req.query.status;
    }
    const rows = await getDb()
      .collection<PaymentDoc>("payments")
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    const orderIds = [...new Set(rows.map((p) => p.orderId))];
    const orders = await getDb()
      .collection<OrderDoc>("orders")
      .find({ _id: { $in: orderIds } })
      .toArray();
    const userMap = new Map(orders.map((o) => [String(o._id), o]));
    const userIds = [...new Set(orders.flatMap((o) => [o.buyerId, o.sellerId]))];
    const users = await getDb()
      .collection<BechedawUserDoc>("users")
      .find({ _id: { $in: userIds.map((id) => (ObjectId.isValid(id) ? new ObjectId(id) : id)) } })
      .toArray()
      .catch(() => []);
    const nameMap = new Map(users.map((u) => [String(u._id), String(u.name ?? "")]));

    res.json({
      success: true,
      data: rows.map((p) => {
        const order = userMap.get(String(p.orderId));
        return {
          _id: String(p._id),
          orderId: String(p.orderId),
          transactionId: p.transactionId,
          buyerName: order ? nameMap.get(order.buyerId) ?? null : null,
          sellerName: order ? nameMap.get(order.sellerId) ?? null : null,
          amount: Number(p.amount.toString()),
          currency: p.currency,
          method: p.method,
          status: p.status,
          paidAt: p.paidAt ?? null,
          createdAt: p.createdAt,
        };
      }),
    });
  });

  return router;
}
