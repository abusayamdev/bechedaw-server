import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { requireAuth, requireRole, toIdValue, type BechedawUserDoc } from "../auth/actor.js";
import { notifyUser } from "../../shared/notifications.js";

/**
 * Seller applications (existing-user upgrade). The applicant keeps
 * role=user while pending; only admin approval flips role to seller.
 * Rejection stores a reason the applicant can see. One pending
 * application per user is enforced by a service check (a partial
 * unique index can be added by operations later).
 */
interface ApplicationDoc {
  _id: ObjectId;
  userId: string;
  businessName: string;
  businessDescription: string;
  nidOrDocument: string;
  status: "pending" | "approved" | "rejected";
  reviewedBy?: string | null;
  reviewedAt?: Date | null;
  rejectionReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const applyBody = z.strictObject({
  businessName: z.string().trim().min(1, "Business name is required").max(100),
  businessDescription: z
    .string()
    .trim()
    .min(10, "Business description must be at least 10 characters")
    .max(2000),
  nidOrDocument: z.string().trim().min(1, "A verification document is required").max(500),
});

function serialize(doc: ApplicationDoc & { userName?: string | null; userEmail?: string | null }) {
  return {
    _id: String(doc._id),
    userId: doc.userId,
    businessName: doc.businessName,
    businessDescription: doc.businessDescription,
    // Document key is never echoed back in full outside admin review.
    nidOrDocument: doc.nidOrDocument ? "stored" : null,
    status: doc.status,
    rejectionReason: doc.rejectionReason ?? null,
    reviewedAt: doc.reviewedAt ?? null,
    createdAt: doc.createdAt,
    userName: doc.userName ?? null,
    userEmail: doc.userEmail ?? null,
  };
}

async function enrich(docs: ApplicationDoc[]) {
  if (docs.length === 0) return [];
  const ids = docs.map((d) => d.userId);
  const users = await getDb()
    .collection<BechedawUserDoc>("users")
    .find({ _id: { $in: ids.map((id) => (ObjectId.isValid(id) ? new ObjectId(id) : id)) } })
    .toArray()
    .catch(() => []);
  const map = new Map(users.map((u) => [String(u._id), u]));
  return docs.map((d) => {
    const u = map.get(d.userId);
    return serialize({
      ...d,
      userName: u ? String(u.name ?? "") : null,
      userEmail: u ? String(u.email ?? "") : null,
    });
  });
}

export function createSellersRouter(): Router {
  const router = Router();
  const col = () => getDb().collection<ApplicationDoc>("sellerApplications");

  router.post("/applications", requireAuth, async (req: Request, res: Response) => {
    if (req.actor!.role === "admin") throw ApiError.forbidden();
    const parsed = applyBody.safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    const existing = await col().findOne({ userId: req.actor!.id, status: "pending" });
    if (existing) {
      throw ApiError.conflict("You already have a pending application");
    }
    const now = new Date();
    const doc: ApplicationDoc = {
      _id: new ObjectId(),
      userId: req.actor!.id,
      businessName: parsed.data.businessName,
      businessDescription: parsed.data.businessDescription,
      nidOrDocument: parsed.data.nidOrDocument,
      status: "pending",
      reviewedBy: null,
      reviewedAt: null,
      rejectionReason: null,
      createdAt: now,
      updatedAt: now,
    };
    await col().insertOne(doc);
    // Mark the account as applying: role stays as-is, sellerStatus=pending.
    await getDb().collection<BechedawUserDoc>("users").updateOne(
      { _id: toIdValue(req.actor!.id) },
      { $set: { sellerStatus: "pending" } },
    );
    res.status(201).json({ success: true, data: serialize(doc) });
  });

  router.get("/applications/me", requireAuth, async (req: Request, res: Response) => {
    const rows = await col()
      .find({ userId: req.actor!.id })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ success: true, data: await enrich(rows) });
  });

  return router;
}

/** Admin application review. */
export function createAdminSellerApplicationsRouter(): Router {
  const router = Router();
  router.use(requireAuth, requireRole("admin"));
  const col = () => getDb().collection<ApplicationDoc>("sellerApplications");

  router.get("/", async (req: Request, res: Response) => {
    const filter: Record<string, unknown> = {};
    if (typeof req.query.status === "string" && req.query.status) {
      filter.status = req.query.status;
    }
    const rows = await col().find(filter).sort({ createdAt: -1 }).limit(100).toArray();
    res.json({ success: true, data: await enrich(rows) });
  });

  router.get("/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Application not found");
    const doc = await col().findOne({ _id: new ObjectId(id) });
    if (!doc) throw ApiError.notFound("Application not found");
    const [data] = await enrich([doc]);
    // Admin review view may include the stored document key.
    res.json({ success: true, data: { ...data, nidOrDocument: doc.nidOrDocument } });
  });

  router.post("/:id/approve", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Application not found");
    const doc = await col().findOne({ _id: new ObjectId(id) });
    if (!doc) throw ApiError.notFound("Application not found");
    if (doc.status !== "pending") throw ApiError.conflict("Application already reviewed");
    const now = new Date();
    // Approve: application + user role/status/business fields together.
    await col().updateOne(
      { _id: doc._id, status: "pending" },
      { $set: { status: "approved", reviewedBy: req.actor!.id, reviewedAt: now, updatedAt: now } },
    );
    await getDb().collection<BechedawUserDoc>("users").updateOne(
      { _id: toIdValue(doc.userId) },
      {
        $set: {
          role: "seller",
          sellerStatus: "approved",
          businessName: doc.businessName,
          businessDescription: doc.businessDescription,
        },
      },
    );
    await notifyUser(
      doc.userId,
      "seller_application",
      "Seller application approved",
      `Congratulations! ${doc.businessName} is now an approved seller. You can start listing products.`,
      "/dashboard/seller",
    );
    res.json({ success: true, data: { id: String(doc._id), status: "approved" } });
  });

  router.post("/:id/reject", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Application not found");
    const doc = await col().findOne({ _id: new ObjectId(id) });
    if (!doc) throw ApiError.notFound("Application not found");
    if (doc.status !== "pending") throw ApiError.conflict("Application already reviewed");
    const reason =
      typeof req.body?.reason === "string" && req.body.reason.trim()
        ? req.body.reason.trim()
        : null;
    if (!reason) throw ApiError.validation("A rejection reason is required");
    const now = new Date();
    await col().updateOne(
      { _id: doc._id, status: "pending" },
      {
        $set: {
          status: "rejected",
          reviewedBy: req.actor!.id,
          reviewedAt: now,
          rejectionReason: reason,
          updatedAt: now,
        },
      },
    );
    const user = await getDb()
      .collection<BechedawUserDoc>("users")
      .findOne({ _id: toIdValue(doc.userId) });
    // Upgrade flow: applicant keeps their previous role; new-seller
    // registrants stay seller/rejected. Reapply allowed later.
    await getDb().collection<BechedawUserDoc>("users").updateOne(
      { _id: toIdValue(doc.userId) },
      {
        $set: {
          sellerStatus: "rejected",
          role: user?.role === "seller" ? "seller" : "user",
        },
      },
    );
    await notifyUser(
      doc.userId,
      "seller_application",
      "Seller application rejected",
      `Your seller application for ${doc.businessName} was rejected. Reason: ${reason}`,
      "/dashboard/user/become-seller",
    );
    res.json({ success: true, data: { id: String(doc._id), status: "rejected" } });
  });

  return router;
}
