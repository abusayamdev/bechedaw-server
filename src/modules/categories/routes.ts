import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { requireAuth, requireRole } from "../auth/actor.js";

/**
 * Categories. Public routes only return active categories.
 * Admin routes (mounted separately) manage all categories.
 * A category that still has listings cannot be deleted — deactivate
 * it instead, or remove/move its listings first.
 */
interface CategoryDoc {
  _id: ObjectId;
  name: string;
  description?: string | null;
  image?: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const categoryBody = z.strictObject({
  name: z.string().trim().min(1, "Name is required").max(60),
  description: z.string().trim().max(280).nullable().optional(),
  image: z.string().trim().max(500).nullable().optional(),
  isActive: z.boolean().optional(),
});

function serialize(doc: CategoryDoc & { listingCount?: number }) {
  return {
    _id: String(doc._id),
    name: doc.name,
    description: doc.description ?? null,
    image: doc.image ?? null,
    isActive: doc.isActive !== false,
    listingCount: doc.listingCount ?? 0,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * Categories with listing counts via $lookup aggregation.
 * Public lists count approved listings only; admin lists count all.
 */
async function listWithCounts(match: Record<string, unknown>, approvedOnly = false) {
  const rows = await getDb()
    .collection<CategoryDoc>("categories")
    .aggregate<CategoryDoc & { listingCount: number }>([
      { $match: match },
      {
        $lookup: {
          from: "listings",
          localField: "_id",
          foreignField: "categoryId",
          as: "_listings",
        },
      },
      {
        $addFields: {
          listingCount: approvedOnly
            ? {
                $size: {
                  $filter: {
                    input: "$_listings",
                    as: "l",
                    cond: { $eq: ["$$l.status", "approved"] },
                  },
                },
              }
            : { $size: "$_listings" },
        },
      },
      { $project: { _listings: 0 } },
      { $sort: { name: 1 } },
    ])
    .toArray();
  return rows.map(serialize);
}

async function assertNameFree(name: string, excludeId?: string) {
  const rx = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
  const filter: Record<string, unknown> = { name: rx };
  if (excludeId) filter._id = { $ne: new ObjectId(excludeId) };
  const existing = await getDb().collection("categories").findOne(filter);
  if (existing) throw ApiError.conflict("A category with this name already exists");
}

export function createCategoriesRouter(): Router {
  const router = Router();

  router.get("/", async (_req: Request, res: Response) => {
    const data = await listWithCounts({ isActive: { $ne: false } }, true);
    res.json({ success: true, data });
  });

  router.get("/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Category not found");
    const [cat] = await listWithCounts({ _id: new ObjectId(id), isActive: { $ne: false } }, true);
    if (!cat) throw ApiError.notFound("Category not found");
    res.json({ success: true, data: cat });
  });

  return router;
}

export function createAdminCategoriesRouter(): Router {
  const router = Router();
  router.use(requireAuth, requireRole("admin"));

  router.get("/", async (_req: Request, res: Response) => {
    res.json({ success: true, data: await listWithCounts({}) });
  });

  router.post("/", async (req: Request, res: Response) => {
    const parsed = categoryBody.safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    await assertNameFree(parsed.data.name);
    const now = new Date();
    const doc: Omit<CategoryDoc, "_id"> = {
      name: parsed.data.name,
      description: parsed.data.description ?? null,
      image: parsed.data.image ?? null,
      isActive: parsed.data.isActive ?? true,
      createdAt: now,
      updatedAt: now,
    };
    const inserted = await getDb().collection<CategoryDoc>("categories").insertOne(doc as CategoryDoc);
    const saved = await getDb().collection<CategoryDoc>("categories").findOne({ _id: inserted.insertedId });
    res.status(201).json({ success: true, data: saved ? serialize(saved) : null });
  });

  router.patch("/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Category not found");
    const parsed = categoryBody.partial().safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    if (parsed.data.name) await assertNameFree(parsed.data.name, id);
    const result = await getDb()
      .collection<CategoryDoc>("categories")
      .updateOne(
        { _id: new ObjectId(id) },
        { $set: { ...parsed.data, updatedAt: new Date() } },
      );
    if (result.matchedCount === 0) throw ApiError.notFound("Category not found");
    const saved = await getDb().collection<CategoryDoc>("categories").findOne({ _id: new ObjectId(id) });
    res.json({ success: true, data: saved ? serialize(saved) : null });
  });

  router.delete("/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Category not found");
    const listingCount = await getDb().collection("listings").countDocuments({
      categoryId: new ObjectId(id),
    });
    if (listingCount > 0) {
      throw ApiError.conflict(
        "This category has listings and cannot be deleted. Deactivate it instead.",
      );
    }
    const result = await getDb().collection("categories").deleteOne({ _id: new ObjectId(id) });
    if (result.deletedCount === 0) throw ApiError.notFound("Category not found");
    res.json({ success: true, data: { id, deleted: true } });
  });

  return router;
}
