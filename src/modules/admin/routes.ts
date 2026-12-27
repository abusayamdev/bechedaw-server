import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { requireAuth, requireRole, toIdValue, type BechedawUserDoc } from "../auth/actor.js";

/**
 * Admin APIs. Every route requires a signed-in admin.
 * analytics + user management against real collections.
 * Listings/orders/payments collections land in later prompts — their
 * aggregates safely return zeros until those modules exist.
 * All routes require an authenticated Admin (DB-fresh role check).
 */
const USER_PROJECTION = {
  password: 0,
  account: 0,
} as const;

function parsePage(query: Request["query"]): { page: number; limit: number; skip: number } {
  const page = Math.max(1, Number(query.page ?? 1) || 1);
  const limit = Math.min(50, Math.max(1, Number(query.limit ?? 20) || 20));
  return { page, limit, skip: (page - 1) * limit };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function countBy(collection: string, field: string): Promise<Record<string, number>> {
  const rows = await getDb()
    .collection(collection)
    .aggregate<{ _id: string | null; count: number }>([
      { $group: { _id: `$${field}`, count: { $sum: 1 } } },
    ])
    .toArray();
  const out: Record<string, number> = {};
  for (const r of rows) out[String(r._id ?? "unknown")] = r.count;
  return out;
}

export function createAdminRouter(): Router {
  const router = Router();
  router.use(requireAuth, requireRole("admin"));

  router.get("/analytics", async (_req: Request, res: Response) => {
    const db = getDb();
    const users = db.collection<BechedawUserDoc>("users");
    const since = new Date();
    since.setDate(1);
    since.setHours(0, 0, 0, 0);
    since.setMonth(since.getMonth() - 5);

    const [
      totalUsers,
      byRole,
      sellerByStatus,
      totalListings,
      listingsByStatus,
      totalOrders,
      ordersByStatus,
      revenueRows,
      monthlyUsers,
      monthlyOrders,
      monthlySales,
      popularCategories,
      paymentsByStatus,
      pendingApplications,
    ] = await Promise.all([
      users.countDocuments(),
      countBy("users", "role"),
      countBy("users", "sellerStatus"),
      db.collection("listings").countDocuments().catch(() => 0),
      countBy("listings", "status").catch(() => ({} as Record<string, number>)),
      db.collection("orders").countDocuments().catch(() => 0),
      countBy("orders", "status").catch(() => ({} as Record<string, number>)),
      db
        .collection("payments")
        .aggregate<{ total: number }>([
          { $match: { status: "paid" } },
          { $group: { _id: null, total: { $sum: { $toDouble: "$amount" } } } },
        ])
        .toArray()
        .catch(() => [] as { total: number }[]),
      users
        .aggregate<{ _id: string; count: number }>([
          { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, count: { $sum: 1 } } },
          { $sort: { _id: -1 } },
          { $limit: 6 },
        ])
        .toArray()
        .catch(() => [] as { _id: string; count: number }[]),
      db
        .collection("orders")
        .aggregate<{ _id: string; count: number }>([
          { $match: { createdAt: { $gte: since } } },
          { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, count: { $sum: 1 } } },
          { $sort: { _id: -1 } },
          { $limit: 6 },
        ])
        .toArray()
        .catch(() => [] as { _id: string; count: number }[]),
      db
        .collection("payments")
        .aggregate<{ _id: string; revenue: number; payments: number }>([
          { $match: { status: "paid", paidAt: { $gte: since } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m", date: "$paidAt" } },
              revenue: { $sum: { $toDouble: "$amount" } },
              payments: { $sum: 1 },
            },
          },
          { $sort: { _id: -1 } },
          { $limit: 6 },
        ])
        .toArray()
        .catch(() => [] as { _id: string; revenue: number; payments: number }[]),
      db
        .collection("listings")
        .aggregate<{ name: string; listings: number; avgPrice: number }>([
          {
            $group: {
              _id: "$categoryId",
              listings: { $sum: 1 },
              avgPrice: { $avg: { $toDouble: "$price" } },
            },
          },
          {
            $lookup: {
              from: "categories",
              localField: "_id",
              foreignField: "_id",
              as: "category",
            },
          },
          { $unwind: { path: "$category", preserveNullAndEmptyArrays: true } },
          {
            $project: {
              _id: 0,
              name: { $ifNull: ["$category.name", "Uncategorized"] },
              listings: 1,
              avgPrice: { $round: [{ $ifNull: ["$avgPrice", 0] }, 0] },
            },
          },
          { $sort: { listings: -1, name: 1 } },
          { $limit: 6 },
        ])
        .toArray()
        .catch(() => [] as { name: string; listings: number; avgPrice: number }[]),
      countBy("payments", "status").catch(() => ({} as Record<string, number>)),
      db
        .collection("sellerApplications")
        .countDocuments({ status: "pending" })
        .catch(() => 0),
    ]);

    res.json({
      success: true,
      data: {
        totals: {
          users: totalUsers,
          sellers: byRole.seller ?? 0,
          listings: totalListings,
          orders: totalOrders,
          revenue: revenueRows[0]?.total ?? 0,
        },
        usersByRole: byRole,
        sellersByStatus: {
          pending: sellerByStatus.pending ?? 0,
          approved: sellerByStatus.approved ?? 0,
          rejected: sellerByStatus.rejected ?? 0,
        },
        listingsByStatus,
        ordersByStatus,
        paymentsByStatus,
        pendingApplications,
        monthlyUsers: monthlyUsers.reverse(),
        monthlyOrders: monthlyOrders.reverse(),
        monthlySales: monthlySales.reverse(),
        popularCategories,
      },
    });
  });

  router.get("/users", async (req: Request, res: Response) => {
    const { page, limit, skip } = parsePage(req.query);
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const filter: Record<string, unknown> = {};
    if (search) {
      const rx = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ name: rx }, { email: rx }];
    }
    if (typeof req.query.role === "string" && req.query.role) {
      filter.role = req.query.role;
    }
    const usersCol = getDb().collection<BechedawUserDoc>("users");
    const [total, rows] = await Promise.all([
      usersCol.countDocuments(filter),
      usersCol
        .find(filter, { projection: USER_PROJECTION })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
    ]);
    res.json({
      success: true,
      data: rows.map((u) => ({ ...u, _id: String(u._id) })),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  });

  router.get("/sellers", async (req: Request, res: Response) => {
    const { page, limit, skip } = parsePage(req.query);
    const filter: Record<string, unknown> = { role: "seller" };
    if (typeof req.query.sellerStatus === "string" && req.query.sellerStatus) {
      filter.sellerStatus = req.query.sellerStatus;
    }
    const usersCol = getDb().collection<BechedawUserDoc>("users");
    const [total, rows] = await Promise.all([
      usersCol.countDocuments(filter),
      usersCol
        .find(filter, { projection: USER_PROJECTION })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray(),
    ]);
    res.json({
      success: true,
      data: rows.map((u) => ({ ...u, _id: String(u._id) })),
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  });

  // One user's full picture: profile, order history (as buyer and as
  // seller), and their listings when they sell.
  router.get("/users/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.validation("Invalid user id");
    const db = getDb();
    const user = await db
      .collection<BechedawUserDoc>("users")
      .findOne({ _id: toIdValue(id) }, { projection: USER_PROJECTION });
    if (!user) throw ApiError.notFound("User not found");

    const [buyerOrders, sellerOrders, listings] = await Promise.all([
      db.collection("orders").find({ buyerId: id }).sort({ createdAt: -1 }).limit(10).toArray(),
      db.collection("orders").find({ sellerId: id }).sort({ createdAt: -1 }).limit(10).toArray(),
      db.collection("listings").find({ sellerId: id }).sort({ createdAt: -1 }).limit(20).toArray(),
    ]);
    const orderView = (o: Record<string, unknown>) => ({
      _id: String(o._id),
      listingTitle: o.listingTitleSnapshot ?? null,
      amount: o.amount ?? null,
      currency: o.currency ?? "BDT",
      status: o.status ?? null,
      paymentStatus: o.paymentStatus ?? null,
      createdAt: o.createdAt ?? null,
    });
    const recentOrders = [...buyerOrders, ...sellerOrders]
      .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
      .slice(0, 10)
      .map(orderView);
    res.json({
      success: true,
      data: {
        user: { ...user, _id: String(user._id) },
        ordersAsBuyer: buyerOrders.length,
        ordersAsSeller: sellerOrders.length,
        listingsCount: listings.length,
        recentOrders,
        listings: listings.map((l) => ({
          _id: String(l._id),
          title: l.title ?? null,
          price: l.price != null ? Number(String(l.price)) : null,
          status: l.status ?? null,
          createdAt: l.createdAt ?? null,
        })),
      },
    });
  });

  const setBanned = (banned: boolean) => async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.validation("Invalid user id");
    if (id === req.actor!.id && banned) {
      throw ApiError.business("You cannot ban your own account");
    }
    const result = await getDb()
      .collection<BechedawUserDoc>("users")
      .updateOne({ _id: toIdValue(id) }, { $set: { isBanned: banned } });
    if (result.matchedCount === 0) throw ApiError.notFound("User not found");
    res.json({ success: true, data: { id, isBanned: banned } });
  };

  router.post("/users/:id/ban", setBanned(true));
  router.post("/users/:id/unban", setBanned(false));

  router.post("/users/:id/promote-seller", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.validation("Invalid user id");
    const result = await getDb()
      .collection<BechedawUserDoc>("users")
      .updateOne(
        { _id: toIdValue(id) },
        { $set: { role: "seller", sellerStatus: "approved" } },
      );
    if (result.matchedCount === 0) throw ApiError.notFound("User not found");
    res.json({
      success: true,
      data: { id, role: "seller", sellerStatus: "approved" },
    });
  });

  return router;
}
