import { Router, type Request, type Response } from "express";

import { getDb } from "../../database/client.js";

/** Public category read (full CRUD is Prompt 09; listings need this now). */
export function createCategoriesRouter(): Router {
  const router = Router();

  router.get("/", async (_req: Request, res: Response) => {
    const rows = await getDb()
      .collection("categories")
      .find({ isActive: { $ne: false } })
      .sort({ name: 1 })
      .toArray();
    res.json({
      success: true,
      data: rows.map((c) => ({ ...c, _id: String(c._id) })),
    });
  });

  return router;
}
