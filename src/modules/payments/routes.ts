// ---------------------------------------------------------------------------
// Previous payment implementation (SSLCommerz) kept for reference.
// It is fully commented out and no longer runs; the active Stripe
// Checkout implementation follows below.
// ---------------------------------------------------------------------------

// import { Router, type Request, type Response } from "express";
// import { randomUUID } from "node:crypto";
// import { Decimal128, MongoServerError, ObjectId } from "mongodb";
// import { z } from "zod";
// 
// import { config } from "../../config/env.js";
// import { getDb } from "../../database/client.js";
// import { ApiError } from "../../shared/errors.js";
// import { logger } from "../../shared/logger.js";
// import { requireAuth, requireRole, type BechedawUserDoc } from "../auth/actor.js";
// 
// /**
//  * Payments via SSLCommerz (sandbox by default). Every attempt gets a
//  * unique internal transactionId (idempotency key). The gateway callback
//  * is verified server-side against the SSLCommerz validation API and the
//  * amount is re-read from the database — client values are never trusted.
//  * Only a verified VALID callback moves payment to paid and order to
//  * confirmed; replays are no-ops because the transition is conditional
//  * on the attempt still being pending.
//  */
// interface PaymentDoc {
//   _id: ObjectId;
//   orderId: ObjectId;
//   transactionId: string;
//   gatewayTransactionId?: string | null;
//   redirectUrl?: string | null;
//   amount: Decimal128;
//   currency: string;
//   method: string;
//   status: "pending" | "paid" | "failed" | "refunded";
//   gatewayResponse?: Record<string, unknown> | null;
//   failureReason?: string | null;
//   paidAt?: Date | null;
//   createdAt: Date;
//   updatedAt: Date;
// }
// 
// interface OrderDoc {
//   _id: ObjectId;
//   buyerId: string;
//   sellerId: string;
//   listingId: ObjectId;
//   amount: Decimal128;
//   currency?: string;
//   status: string;
//   paymentStatus: string;
// }
// 
// interface ListingDoc {
//   _id: ObjectId;
//   status: string;
//   reservation?: { orderId: ObjectId; expiresAt: Date } | null;
// }
// 
// const checkoutBody = z.strictObject({
//   orderId: z.string().refine((v) => ObjectId.isValid(v), "Invalid order"),
//   idempotencyKey: z.string().trim().max(100).optional(),
// });
// 
// let indexesReady: Promise<void> | null = null;
// 
// /** Unique transaction ids and at most one pending attempt per order. */
// function ensurePaymentIndexes(): Promise<void> {
//   if (!indexesReady) {
//     const col = getDb().collection<PaymentDoc>("payments");
//     indexesReady = Promise.all([
//       col.createIndex({ transactionId: 1 }, { unique: true }),
//       col.createIndex(
//         { orderId: 1 },
//         {
//           unique: true,
//           partialFilterExpression: { status: "pending" },
//           name: "one_pending_payment_per_order",
//         },
//       ),
//     ])
//       .then(() => undefined)
//       .catch((err) => {
//         indexesReady = null;
//         throw err;
//       });
//   }
//   return indexesReady;
// }
// 
// function sslBase(): string {
//   return config.sslcommerzSandbox
//     ? "https://sandbox.sslcommerz.com"
//     : "https://securepay.sslcommerz.com";
// }
// 
// interface SslInitResponse {
//   status?: string;
//   failedreason?: string;
//   GatewayPageURL?: string;
//   sessionkey?: string;
//   tran_id?: string;
// }
// 
// async function sslInit(payload: Record<string, string>): Promise<SslInitResponse> {
//   const res = await fetch(`${sslBase()}/gwprocess/v4/api.php`, {
//     method: "POST",
//     headers: { "content-type": "application/x-www-form-urlencoded" },
//     body: new URLSearchParams(payload),
//   });
//   return (await res.json().catch(() => ({}))) as SslInitResponse;
// }
// 
// interface SslValidateResponse {
//   status?: string;
//   tran_id?: string;
//   val_id?: string;
//   currency?: string;
//   amount?: string;
//   store_amount?: string;
//   bank_tran_id?: string;
//   card_type?: string;
// }
// 
// async function sslValidate(valId: string): Promise<SslValidateResponse> {
//   const params = new URLSearchParams({
//     val_id: valId,
//     store_id: config.sslcommerzStoreId ?? "",
//     store_passwd: config.sslcommerzStorePassword ?? "",
//     format: "json",
//   });
//   const res = await fetch(`${sslBase()}/validator/api/validationserverAPI.php?${params}`);
//   return (await res.json().catch(() => ({}))) as SslValidateResponse;
// }
// 
// type CallbackOutcome = "paid" | "failed" | "already-processed" | "not-found" | "invalid";
// 
// /**
//  * Shared by the IPN callback and the browser return URLs. Safe to call
//  * more than once for the same transaction.
//  */
// async function processGatewayCallback(
//   body: Record<string, unknown>,
// ): Promise<{ outcome: CallbackOutcome; orderId: string }> {
//   const col = () => getDb().collection<PaymentDoc>("payments");
//   const valId = String(body.val_id ?? "");
//   const status = String(body.status ?? "");
//   const tranId = String(body.tran_id ?? "");
//   if (!tranId) return { outcome: "invalid", orderId: "" };
// 
//   const payment = await col().findOne({ transactionId: tranId });
//   if (!payment) return { outcome: "not-found", orderId: "" };
//   const orderId = String(payment.orderId);
//   if (payment.status !== "pending") {
//     // Replay: acknowledge without changing anything.
//     return { outcome: payment.status === "paid" ? "already-processed" : "failed", orderId };
//   }
//   if (!valId) return { outcome: "invalid", orderId };
// 
//   let verified = false;
//   let meta: Record<string, unknown> = { val_id: valId, status };
//   try {
//     const validation = await sslValidate(valId);
//     meta = { ...meta, ...(validation as Record<string, unknown>) };
//     verified =
//       (validation.status === "VALID" || validation.status === "VALIDATED") &&
//       (!validation.tran_id || validation.tran_id === tranId);
//   } catch (err) {
//     logger.warn({ err }, "SSLCommerz validation API failed");
//   }
// 
//   const failPayment = async (reason: string, response: Record<string, unknown> = meta) => {
//     await col().updateOne(
//       { _id: payment._id, status: "pending" },
//       { $set: { status: "failed", failureReason: reason, gatewayResponse: response, updatedAt: new Date() } },
//     );
//     await getDb()
//       .collection<OrderDoc>("orders")
//       .updateOne(
//         { _id: payment.orderId, status: "pending", paymentStatus: { $ne: "paid" } },
//         { $set: { paymentStatus: "failed", updatedAt: new Date() } },
//       )
//       .catch(() => undefined);
//     return { outcome: "failed" as const, orderId };
//   };
// 
//   if (!verified || status === "FAILED" || status === "CANCELLED") {
//     return failPayment(
//       status === "CANCELLED" ? "Payment cancelled by buyer" : "Gateway did not confirm the payment",
//     );
//   }
// 
//   // Amount double-check against the database order total.
//   const order = await getDb().collection<OrderDoc>("orders").findOne({ _id: payment.orderId });
//   if (!order || order.status === "cancelled" || order.status === "refunded") {
//     return failPayment("Order is no longer payable");
//   }
//   const expected = Number(order.amount.toString());
//   const received = Number(meta.amount ?? body.amount ?? 0);
//   if (!Number.isFinite(received) || Math.abs(received - expected) > 0.01) {
//     return failPayment("Amount mismatch");
//   }
// 
//   const now = new Date();
//   // Conditional transition: only a pending attempt can become paid.
//   const updated = await col().updateOne(
//     { _id: payment._id, status: "pending" },
//     {
//       $set: {
//         status: "paid",
//         gatewayTransactionId: valId,
//         gatewayResponse: meta,
//         failureReason: null,
//         paidAt: now,
//         updatedAt: now,
//       },
//     },
//   );
//   if (updated.matchedCount === 0) {
//     return { outcome: "already-processed", orderId };
//   }
//   await getDb().collection<OrderDoc>("orders").updateOne(
//     { _id: order._id, paymentStatus: { $ne: "paid" } },
//     { $set: { paymentStatus: "paid", status: "confirmed", updatedAt: now } },
//   );
//   // Single-unit item is sold; reservation is cleared.
//   await getDb().collection<ListingDoc>("listings").updateOne(
//     { _id: order.listingId },
//     { $set: { status: "sold", reservation: null, updatedAt: now } },
//   );
//   return { outcome: "paid", orderId };
// }
// 
// function clientOrderUrl(orderId: string, outcome: string): string {
//   const origin = config.clientOrigin ?? "http://localhost:3000";
//   return `${origin}/dashboard/user/orders/${orderId}?payment=${outcome}`;
// }
// 
// export function createPaymentsRouter(): Router {
//   const router = Router();
//   const col = () => getDb().collection<PaymentDoc>("payments");
// 
//   // Initiate checkout for a valid, unpaid, non-cancelled order.
//   router.post("/checkout", requireAuth, async (req: Request, res: Response) => {
//     if (!config.sslcommerzStoreId || !config.sslcommerzStorePassword) {
//       throw new ApiError(
//         503,
//         "NOT_READY",
//         "The payment gateway is not configured on the server yet",
//       );
//     }
//     const parsed = checkoutBody.safeParse(req.body);
//     if (!parsed.success) throw ApiError.validation("Invalid request");
//     await ensurePaymentIndexes();
// 
//     const orderId = new ObjectId(parsed.data.orderId);
//     const order = await getDb().collection<OrderDoc>("orders").findOne({ _id: orderId });
//     if (!order) throw ApiError.notFound("Order not found");
//     if (order.buyerId !== req.actor!.id) throw ApiError.forbidden();
//     if (order.status === "cancelled" || order.status === "refunded") {
//       throw ApiError.conflict("This order can no longer be paid");
//     }
//     if (order.paymentStatus === "paid") {
//       throw ApiError.conflict("This order is already paid");
//     }
// 
//     const existing = parsed.data.idempotencyKey
//       ? await col().findOne({ transactionId: parsed.data.idempotencyKey })
//       : await col().findOne({ orderId, status: "pending" });
//     if (existing) {
//       if (existing.orderId.equals(orderId) && existing.redirectUrl) {
//         res.json({
//           success: true,
//           data: {
//             paymentId: String(existing._id),
//             transactionId: existing.transactionId,
//             redirectUrl: existing.redirectUrl,
//           },
//         });
//         return;
//       }
//       throw ApiError.conflict(
//         "A payment is already in progress for this order. Please finish it or try again shortly.",
//       );
//     }
// 
//     const transactionId = parsed.data.idempotencyKey ?? `TXN-${randomUUID()}`;
//     const amount = Number(order.amount.toString());
//     const now = new Date();
//     const payment: PaymentDoc = {
//       _id: new ObjectId(),
//       orderId,
//       transactionId,
//       gatewayTransactionId: null,
//       redirectUrl: null,
//       amount: order.amount,
//       currency: order.currency ?? "BDT",
//       method: "sslcommerz",
//       status: "pending",
//       gatewayResponse: null,
//       failureReason: null,
//       paidAt: null,
//       createdAt: now,
//       updatedAt: now,
//     };
//     try {
//       await col().insertOne(payment);
//     } catch (err) {
//       if (err instanceof MongoServerError && err.code === 11000) {
//         throw ApiError.conflict(
//           "A payment is already in progress for this order. Please finish it or try again shortly.",
//         );
//       }
//       throw err;
//     }
// 
//     const publicBase = config.betterAuthUrl ?? `http://localhost:${config.port}`;
//     const payload: Record<string, string> = {
//       store_id: config.sslcommerzStoreId,
//       store_passwd: config.sslcommerzStorePassword,
//       total_amount: String(amount),
//       currency: order.currency ?? "BDT",
//       tran_id: transactionId,
//       success_url: `${publicBase}/api/v1/payments/return/success`,
//       fail_url: `${publicBase}/api/v1/payments/return/fail`,
//       cancel_url: `${publicBase}/api/v1/payments/return/cancel`,
//       ipn_url: `${publicBase}/api/v1/payments/callback`,
//       cus_name: req.actor!.name || "Customer",
//       cus_email: req.actor!.email || "",
//       shipping_method: "NO",
//       product_name: "Bechedaw order",
//       product_category: "General",
//       product_profile: "general",
//     };
//     let init: SslInitResponse;
//     try {
//       init = await sslInit(payload);
//     } catch (err) {
//       logger.error({ err }, "SSLCommerz session init failed");
//       await col().updateOne(
//         { _id: payment._id, status: "pending" },
//         {
//           $set: {
//             status: "failed",
//             failureReason: "Could not reach the payment gateway",
//             updatedAt: new Date(),
//           },
//         },
//       );
//       throw new ApiError(502, "PAYMENT_VERIFICATION_FAILED", "Could not reach the payment gateway. Please try again.");
//     }
//     if (init.status !== "SUCCESS" || !init.GatewayPageURL) {
//       await col().updateOne(
//         { _id: payment._id, status: "pending" },
//         {
//           $set: {
//             status: "failed",
//             failureReason: init.failedreason ?? "Gateway did not accept the payment",
//             gatewayResponse: { ...init },
//             updatedAt: new Date(),
//           },
//         },
//       );
//       throw ApiError.business(
//         init.failedreason ?? "The payment gateway rejected this transaction",
//       );
//     }
//     await col().updateOne(
//       { _id: payment._id },
//       { $set: { redirectUrl: init.GatewayPageURL, updatedAt: new Date() } },
//     );
// 
//     res.status(201).json({
//       success: true,
//       data: {
//         paymentId: String(payment._id),
//         transactionId,
//         redirectUrl: init.GatewayPageURL,
//       },
//     });
//   });
// 
//   // IPN callback: SSLCommerz posts a form here. Server-side validation
//   // against the SSLCommerz API decides the outcome — never the client.
//   router.post("/callback", async (req: Request, res: Response) => {
//     const result = await processGatewayCallback((req.body ?? {}) as Record<string, unknown>);
//     if (result.outcome === "invalid" || result.outcome === "not-found") {
//       res.status(400).json({
//         success: false,
//         error: { code: "VALIDATION_ERROR", message: "Invalid callback" },
//       });
//       return;
//     }
//     res.json({ success: true, data: { status: result.outcome } });
//   });
// 
//   // Browser return after the gateway: SSLCommerz posts the same fields
//   // here (success/fail/cancel), verify them and send the buyer back to
//   // their order page.
//   const handleReturn = async (req: Request, res: Response) => {
//     const body = (req.body ?? {}) as Record<string, unknown>;
//     const tranId = String(body.tran_id ?? req.query.tran_id ?? "");
//     let orderId = "";
//     let outcome = String(req.params.outcome ?? "fail");
//     if (body.val_id && tranId) {
//       const result = await processGatewayCallback(body);
//       orderId = result.orderId;
//       if (result.outcome === "paid" || result.outcome === "already-processed") outcome = "success";
//       else if (req.params.outcome === "cancel") outcome = "cancel";
//       else outcome = "fail";
//     } else if (tranId) {
//       const payment = await col().findOne({ transactionId: tranId }).catch(() => null);
//       orderId = payment ? String(payment.orderId) : "";
//       if (payment?.status === "paid") outcome = "success";
//       else {
//         if (payment?.status === "pending") {
//           // No validation id on fail/cancel returns: release the pending
//           // attempt so the buyer can retry.
//           await col().updateOne(
//             { _id: payment._id, status: "pending" },
//             {
//               $set: {
//                 status: "failed",
//                 failureReason:
//                   String(body.status ?? "") === "CANCELLED"
//                     ? "Payment cancelled by buyer"
//                     : "Payment was not completed",
//                 gatewayResponse: { ...body },
//                 updatedAt: new Date(),
//               },
//             },
//           );
//           await getDb()
//             .collection<OrderDoc>("orders")
//             .updateOne(
//               { _id: payment.orderId, status: "pending", paymentStatus: { $ne: "paid" } },
//               { $set: { paymentStatus: "failed", updatedAt: new Date() } },
//             )
//             .catch(() => undefined);
//         }
//         outcome = req.params.outcome === "cancel" ? "cancel" : "fail";
//       }
//     }
//     res.redirect(orderId ? clientOrderUrl(orderId, outcome) : `${config.clientOrigin ?? "http://localhost:3000"}/dashboard/user/orders?payment=${outcome}`);
//   };
//   router.post("/return/:outcome", handleReturn);
//   router.get("/return/:outcome", handleReturn);
// 
//   // Buyer's own payment history.
//   router.get("/me", requireAuth, async (req: Request, res: Response) => {
//     const orders = await getDb()
//       .collection<OrderDoc>("orders")
//       .find({ buyerId: req.actor!.id })
//       .toArray();
//     const ids = orders.map((o) => o._id);
//     if (ids.length === 0) {
//       res.json({ success: true, data: [] });
//       return;
//     }
//     const rows = await col().find({ orderId: { $in: ids } }).sort({ createdAt: -1 }).limit(50).toArray();
//     res.json({
//       success: true,
//       data: rows.map((p) => ({
//         _id: String(p._id),
//         orderId: String(p.orderId),
//         transactionId: p.transactionId,
//         amount: Number(p.amount.toString()),
//         currency: p.currency,
//         method: p.method,
//         status: p.status,
//         paidAt: p.paidAt ?? null,
//         createdAt: p.createdAt,
//       })),
//     });
//   });
// 
//   return router;
// }
// 
// /** Admin transactions overview. */
// export function createAdminPaymentsRouter(): Router {
//   const router = Router();
//   router.use(requireAuth, requireRole("admin"));
// 
//   router.get("/", async (req: Request, res: Response) => {
//     const filter: Record<string, unknown> = {};
//     if (typeof req.query.status === "string" && req.query.status) {
//       filter.status = req.query.status;
//     }
//     const rows = await getDb()
//       .collection<PaymentDoc>("payments")
//       .find(filter)
//       .sort({ createdAt: -1 })
//       .limit(100)
//       .toArray();
//     const orderIds = [...new Set(rows.map((p) => p.orderId))];
//     const orders = await getDb()
//       .collection<OrderDoc>("orders")
//       .find({ _id: { $in: orderIds } })
//       .toArray();
//     const userMap = new Map(orders.map((o) => [String(o._id), o]));
//     const userIds = [...new Set(orders.flatMap((o) => [o.buyerId, o.sellerId]))];
//     const users = await getDb()
//       .collection<BechedawUserDoc>("users")
//       .find({ _id: { $in: userIds.map((id) => (ObjectId.isValid(id) ? new ObjectId(id) : id)) } })
//       .toArray()
//       .catch(() => []);
//     const nameMap = new Map(users.map((u) => [String(u._id), String(u.name ?? "")]));
// 
//     res.json({
//       success: true,
//       data: rows.map((p) => {
//         const order = userMap.get(String(p.orderId));
//         return {
//           _id: String(p._id),
//           orderId: String(p.orderId),
//           transactionId: p.transactionId,
//           buyerName: order ? nameMap.get(order.buyerId) ?? null : null,
//           sellerName: order ? nameMap.get(order.sellerId) ?? null : null,
//           amount: Number(p.amount.toString()),
//           currency: p.currency,
//           method: p.method,
//           status: p.status,
//           paidAt: p.paidAt ?? null,
//           createdAt: p.createdAt,
//         };
//       }),
//     });
//   });
// 
//   return router;
// }
// 

// ===== Active implementation: Stripe Checkout =====
import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { Decimal128, MongoServerError, ObjectId } from "mongodb";
import Stripe from "stripe";
import { z } from "zod";

import { config } from "../../config/env.js";
import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { logger } from "../../shared/logger.js";
import { notifyUser } from "../../shared/notifications.js";
import { requireAuth, requireRole, type BechedawUserDoc } from "../auth/actor.js";

/**
 * Payments via Stripe Checkout (hosted page).
 *
 * Flow: the client creates an order, then the server creates a Stripe
 * Checkout Session from the database amount and returns its hosted URL.
 * Fulfillment (paid + confirmed + sold) happens only after Stripe proves
 * the payment: on the browser return we retrieve the session and check
 * it, and webhooks (`checkout.session.completed`, async variants,
 * failures, Stripe-side refunds) are the authoritative path. Webhook
 * bodies are verified with the endpoint secret and every transition is
 * conditional on the attempt still being pending, so duplicate events
 * are safe no-ops. Client-supplied amounts are never trusted.
 */
interface PaymentDoc {
  _id: ObjectId;
  orderId: ObjectId;
  transactionId: string;
  gatewayTransactionId?: string | null;
  stripeCheckoutSessionId?: string | null;
  stripePaymentIntentId?: string | null;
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
  listingTitleSnapshot?: string;
  listingImageSnapshot?: string | null;
  status: string;
  paymentStatus: string;
  refundedAt?: Date | null;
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

function getStripe(): Stripe | null {
  return config.stripeSecretKey ? new Stripe(config.stripeSecretKey) : null;
}

function requireStripe(): Stripe {
  const stripe = getStripe();
  if (!stripe) {
    throw new ApiError(
      503,
      "NOT_READY",
      "The payment gateway is not configured on the server yet",
    );
  }
  return stripe;
}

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
      col.createIndex(
        { stripeCheckoutSessionId: 1 },
        {
          unique: true,
          partialFilterExpression: { stripeCheckoutSessionId: { $exists: true, $gt: "" } },
          name: "one_payment_per_stripe_session",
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

function paymentIntentIdOf(session: Stripe.Checkout.Session): string | null {
  const pi = session.payment_intent;
  if (typeof pi === "string") return pi;
  return pi?.id ?? null;
}

/** Mark a pending attempt (and its unpaid order) failed. Idempotent. */
async function failPendingPayment(
  payment: PaymentDoc,
  reason: string,
  gatewayResponse?: Record<string, unknown> | null,
): Promise<void> {
  const now = new Date();
  await getDb()
    .collection<PaymentDoc>("payments")
    .updateOne(
      { _id: payment._id, status: "pending" },
      {
        $set: {
          status: "failed",
          failureReason: reason,
          ...(gatewayResponse !== undefined ? { gatewayResponse } : {}),
          updatedAt: now,
        },
      },
    );
  await getDb()
    .collection<OrderDoc>("orders")
    .updateOne(
      { _id: payment.orderId, status: "pending", paymentStatus: { $ne: "paid" } },
      { $set: { paymentStatus: "failed", updatedAt: now } },
    )
    .catch(() => undefined);
}

type FulfillOutcome = "paid" | "already-processed" | "unpaid" | "failed" | "not-found";

/**
 * Fulfill a Checkout Session after verifying it with the Stripe API:
 * payment_status must be paid, and the session total / currency must
 * match the database order. Safe to call repeatedly (webhook + return).
 */
async function fulfillCheckoutSession(
  session: Stripe.Checkout.Session,
): Promise<{ outcome: FulfillOutcome; orderId: string }> {
  const col = () => getDb().collection<PaymentDoc>("payments");
  const transactionId = session.metadata?.transactionId ?? "";
  const sessionId = session.id;

  const payment =
    (transactionId ? await col().findOne({ transactionId }) : null) ??
    (await col().findOne({ stripeCheckoutSessionId: sessionId }));
  if (!payment) return { outcome: "not-found", orderId: "" };
  const orderId = String(payment.orderId);

  if (payment.status === "paid") return { outcome: "already-processed", orderId };
  if (payment.status === "refunded") return { outcome: "already-processed", orderId };
  if (payment.status === "failed") return { outcome: "failed", orderId };
  if (session.payment_status !== "paid") return { outcome: "unpaid", orderId };

  const order = await getDb().collection<OrderDoc>("orders").findOne({ _id: payment.orderId });
  if (!order || order.status === "cancelled" || order.status === "refunded") {
    await failPendingPayment(payment, "Order is no longer payable");
    return { outcome: "failed", orderId };
  }

  const expectedMinor = Math.round(Number(order.amount.toString()) * 100);
  const currencyOk =
    !session.currency ||
    session.currency.toLowerCase() === (order.currency ?? "BDT").toLowerCase();
  if (session.amount_total !== expectedMinor || !currencyOk) {
    await failPendingPayment(payment, "Amount mismatch", {
      amount_total: session.amount_total ?? null,
      currency: session.currency ?? null,
      expectedMinor,
    });
    return { outcome: "failed", orderId };
  }

  const paymentIntentId = paymentIntentIdOf(session);
  const now = new Date();
  const updated = await col().updateOne(
    { _id: payment._id, status: "pending" },
    {
      $set: {
        status: "paid",
        gatewayTransactionId: paymentIntentId ?? sessionId,
        stripeCheckoutSessionId: sessionId,
        stripePaymentIntentId: paymentIntentId,
        failureReason: null,
        gatewayResponse: {
          sessionStatus: session.status,
          paymentStatus: session.payment_status,
          amountTotal: session.amount_total,
          currency: session.currency,
        },
        paidAt: now,
        updatedAt: now,
      },
    },
  );
  if (updated.matchedCount === 0) return { outcome: "already-processed", orderId };

  await getDb().collection<OrderDoc>("orders").updateOne(
    { _id: order._id, paymentStatus: { $ne: "paid" } },
    { $set: { paymentStatus: "paid", status: "confirmed", updatedAt: now } },
  );
  // Single-unit item is sold; reservation is cleared.
  await getDb().collection<ListingDoc>("listings").updateOne(
    { _id: order.listingId },
    { $set: { status: "sold", reservation: null, updatedAt: now } },
  );
  await notifyUser(
    order.buyerId,
    "payment",
    "Payment successful",
    `Payment received for "${order.listingTitleSnapshot}". The seller will ship it soon.`,
    `/dashboard/orders/${order._id}`,
  );
  return { outcome: "paid", orderId };
}

/** Fail the pending attempt linked to a Stripe session or payment intent. */
async function failByStripeRef(
  sessionId: string | null,
  paymentIntentId: string | null,
  reason: string,
): Promise<void> {
  const payments = getDb().collection<PaymentDoc>("payments");
  const payment =
    (sessionId ? await payments.findOne({ stripeCheckoutSessionId: sessionId }) : null) ??
    (paymentIntentId ? await payments.findOne({ stripePaymentIntentId: paymentIntentId }) : null) ??
    (paymentIntentId ? await payments.findOne({ gatewayTransactionId: paymentIntentId }) : null);
  if (payment?.status === "pending") {
    await failPendingPayment(payment, reason);
  }
}

function clientOrderUrl(orderId: string, outcome: string): string {
  const origin = config.clientOrigin ?? "http://localhost:3000";
  return `${origin}/dashboard/orders/${orderId}?payment=${outcome}`;
}

function serverBase(): string {
  return config.betterAuthUrl ?? `http://localhost:${config.port}`;
}

export function createPaymentsRouter(): Router {
  const router = Router();
  const col = () => getDb().collection<PaymentDoc>("payments");

  // Initiate checkout: build a Stripe Checkout Session from the DB order.
  router.post("/checkout", requireAuth, async (req: Request, res: Response) => {
    const stripe = requireStripe();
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

    // Reuse a live pending attempt instead of creating a second session.
    const existing = parsed.data.idempotencyKey
      ? await col().findOne({ transactionId: parsed.data.idempotencyKey })
      : await col().findOne({ orderId, status: "pending" });
    if (existing) {
      if (!existing.orderId.equals(orderId)) {
        throw ApiError.conflict("A payment is already in progress for this order");
      }
      if (existing.status === "paid") throw ApiError.conflict("This order is already paid");
      if (existing.redirectUrl && existing.stripeCheckoutSessionId) {
        let reusable = true;
        try {
          const prev = await stripe.checkout.sessions.retrieve(existing.stripeCheckoutSessionId);
          if (prev.status === "complete") {
            const result = await fulfillCheckoutSession(prev);
            if (result.outcome === "paid" || result.outcome === "already-processed") {
              throw ApiError.conflict("This order is already paid");
            }
            reusable = false;
          } else if (prev.status === "expired") {
            reusable = false;
          }
        } catch (err) {
          if (err instanceof ApiError) throw err;
          reusable = false;
        }
        if (reusable) {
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
        await failPendingPayment(existing, "Checkout session expired");
      } else {
        throw ApiError.conflict(
          "A payment is already in progress for this order. Please finish it or try again shortly.",
        );
      }
    }

    const transactionId = parsed.data.idempotencyKey ?? `TXN-${randomUUID()}`;
    const amount = Number(order.amount.toString());
    const unitAmount = Math.round(amount * 100);
    const currency = (order.currency ?? "BDT").toLowerCase();
    const now = new Date();
    const payment: PaymentDoc = {
      _id: new ObjectId(),
      orderId,
      transactionId,
      gatewayTransactionId: null,
      stripeCheckoutSessionId: null,
      stripePaymentIntentId: null,
      redirectUrl: null,
      amount: order.amount,
      currency: order.currency ?? "BDT",
      method: "stripe",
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

    const metadata = {
      orderId: String(orderId),
      transactionId,
      buyerId: req.actor!.id,
    };
    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.create(
        {
          mode: "payment",
          submit_type: "pay",
          customer_email: req.actor!.email || undefined,
          client_reference_id: String(orderId),
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency,
                unit_amount: unitAmount,
                product_data: {
                  name: order.listingTitleSnapshot ?? "Bechedaw order",
                  ...(order.listingImageSnapshot
                    ? { images: [order.listingImageSnapshot] }
                    : {}),
                },
              },
            },
          ],
          payment_intent_data: { metadata },
          metadata,
          success_url: `${serverBase()}/api/v1/payments/return/success?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${serverBase()}/api/v1/payments/return/cancel?transaction_id=${encodeURIComponent(transactionId)}`,
        },
        { idempotencyKey: transactionId },
      );
    } catch (err) {
      logger.error({ err }, "Stripe Checkout Session creation failed");
      await failPendingPayment(payment, "Could not start the payment with the gateway");
      throw new ApiError(
        502,
        "PAYMENT_VERIFICATION_FAILED",
        "Could not start the payment. Please try again.",
      );
    }

    if (!session.url) {
      await failPendingPayment(payment, "Gateway did not return a checkout URL");
      throw new ApiError(
        502,
        "PAYMENT_VERIFICATION_FAILED",
        "Could not start the payment. Please try again.",
      );
    }

    const paymentIntentId = paymentIntentIdOf(session);
    await col().updateOne(
      { _id: payment._id },
      {
        $set: {
          redirectUrl: session.url,
          stripeCheckoutSessionId: session.id,
          stripePaymentIntentId: paymentIntentId,
          gatewayTransactionId: paymentIntentId,
          updatedAt: new Date(),
        },
      },
    );

    res.status(201).json({
      success: true,
      data: {
        paymentId: String(payment._id),
        transactionId,
        redirectUrl: session.url,
        sessionId: session.id,
      },
    });
  });

  // Stripe webhook: the authoritative fulfillment path. The raw body is
  // read in app.ts before the JSON parser so signatures can be verified.
  router.post("/webhook", async (req: Request, res: Response) => {
    const stripe = getStripe();
    if (!stripe || !config.stripeWebhookSecret) {
      res.status(503).json({
        success: false,
        error: { code: "NOT_READY", message: "Webhook is not configured on the server yet" },
      });
      return;
    }
    const signature = req.header("stripe-signature");
    const rawBody = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === "string"
        ? Buffer.from(req.body)
        : null;
    if (!signature || !rawBody) {
      res.status(400).json({
        success: false,
        error: { code: "VALIDATION_ERROR", message: "Invalid webhook request" },
      });
      return;
    }

    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(rawBody, signature, config.stripeWebhookSecret);
    } catch (err) {
      logger.warn({ err }, "Stripe webhook signature verification failed");
      res.status(400).json({
        success: false,
        error: { code: "VALIDATION_ERROR", message: "Invalid webhook signature" },
      });
      return;
    }

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const session = event.data.object as Stripe.Checkout.Session;
        const result = await fulfillCheckoutSession(session);
        if (result.outcome === "not-found") {
          logger.warn({ sessionId: session.id }, "Webhook for unknown checkout session");
        }
        break;
      }
      case "checkout.session.expired": {
        const session = event.data.object as Stripe.Checkout.Session;
        await failByStripeRef(session.id, paymentIntentIdOf(session), "Checkout session expired");
        break;
      }
      case "checkout.session.async_payment_failed": {
        const session = event.data.object as Stripe.Checkout.Session;
        await failByStripeRef(
          session.id,
          paymentIntentIdOf(session),
          "Delayed payment method failed",
        );
        break;
      }
      case "payment_intent.payment_failed": {
        const intent = event.data.object as Stripe.PaymentIntent;
        await failByStripeRef(null, intent.id, "Payment failed");
        break;
      }
      case "charge.refunded": {
        const charge = event.data.object as Stripe.Charge;
        if (charge.payment_intent) {
          const payment = await col().findOne({
            stripePaymentIntentId: String(charge.payment_intent),
          });
          const fullyRefunded =
            charge.amount_refunded >= charge.amount && charge.amount > 0;
          if (payment && fullyRefunded && payment.status === "paid") {
            const now = new Date();
            await col().updateOne(
              { _id: payment._id, status: "paid" },
              { $set: { status: "refunded", updatedAt: now } },
            );
            await getDb()
              .collection<OrderDoc>("orders")
              .updateOne(
                { _id: payment.orderId, paymentStatus: "paid" },
                { $set: { status: "refunded", paymentStatus: "refunded", refundedAt: now, updatedAt: now } },
              )
              .catch(() => undefined);
          }
        }
        break;
      }
      default:
        break;
    }

    res.json({ success: true, data: { received: true } });
  });

  // Browser return after Checkout: verify the session server-side, then
  // send the buyer to their order page. Webhooks still fulfill payments
  // whose buyers never come back.
  const handleReturn = async (req: Request, res: Response) => {
    const outcomeParam = String(req.params.outcome ?? "");
    const sessionId = String(req.query.session_id ?? "");
    const transactionId = String(
      req.query.transaction_id ?? req.query.tran_id ?? "",
    );

    if (outcomeParam === "success" && sessionId) {
      const stripe = getStripe();
      let orderId = "";
      let outcome = "fail";
      if (stripe) {
        try {
          const session = await stripe.checkout.sessions.retrieve(sessionId, {
            expand: ["line_items"],
          });
          const result = await fulfillCheckoutSession(session);
          orderId = result.orderId;
          outcome =
            result.outcome === "paid" || result.outcome === "already-processed"
              ? "success"
              : "fail";
        } catch (err) {
          logger.warn({ err }, "Stripe return verification failed");
        }
      }
      if (!orderId && sessionId) {
        const payment = await col()
          .findOne({ stripeCheckoutSessionId: sessionId })
          .catch(() => null);
        orderId = payment ? String(payment.orderId) : "";
        if (payment?.status === "paid") outcome = "success";
      }
      res.redirect(
        orderId
          ? clientOrderUrl(orderId, outcome)
          : `${config.clientOrigin ?? "http://localhost:3000"}/dashboard/user/orders?payment=${outcome}`,
      );
      return;
    }

    if (outcomeParam === "cancel" && transactionId) {
      const payment = await col().findOne({ transactionId }).catch(() => null);
      if (payment?.status === "pending") {
        await failPendingPayment(payment, "Payment cancelled by buyer");
      }
      const orderId = payment ? String(payment.orderId) : "";
      res.redirect(
        orderId
          ? clientOrderUrl(orderId, "cancel")
          : `${config.clientOrigin ?? "http://localhost:3000"}/dashboard/user/orders?payment=cancel`,
      );
      return;
    }

    res.redirect(
      `${config.clientOrigin ?? "http://localhost:3000"}/dashboard/user/orders?payment=${outcomeParam || "fail"}`,
    );
  };
  router.get("/return/:outcome", handleReturn);
  router.post("/return/:outcome", handleReturn);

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
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      const rx = new RegExp(
        search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
        "i",
      );
      filter.$or = [
        { transactionId: rx },
        ...(ObjectId.isValid(search) ? [{ orderId: new ObjectId(search) }] : []),
      ];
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
    const orderMap = new Map(orders.map((o) => [String(o._id), o]));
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
        const order = orderMap.get(String(p.orderId));
        return {
          _id: String(p._id),
          orderId: String(p.orderId),
          transactionId: p.transactionId,
          buyerName: order ? nameMap.get(order.buyerId) ?? null : null,
          sellerName: order ? nameMap.get(order.sellerId) ?? null : null,
          listingTitleSnapshot: order?.listingTitleSnapshot ?? null,
          listingImageSnapshot: order?.listingImageSnapshot ?? null,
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
