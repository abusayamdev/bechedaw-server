import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { requireAuth } from "../auth/actor.js";

/**
 * In-app notifications for the signed-in user: list (newest first,
 * with unread count), mark one read, mark all read.
 */
interface NotificationDoc {
  _id: ObjectId;
  userId: string;
  type: string;
  title: string;
  message: string;
  link: string | null;
  isRead: boolean;
  createdAt: Date;
}

export function createNotificationsRouter(): Router {
  const router = Router();
  const col = () => getDb().collection<NotificationDoc>("notifications");

  router.get("/me", requireAuth, async (req: Request, res: Response) => {
    const userId = req.actor!.id;
    const [rows, unreadCount] = await Promise.all([
      col().find({ userId }).sort({ createdAt: -1 }).limit(50).toArray(),
      col().countDocuments({ userId, isRead: false }),
    ]);
    res.json({
      success: true,
      data: rows.map((n) => ({
        _id: String(n._id),
        type: n.type,
        title: n.title,
        message: n.message,
        link: n.link,
        isRead: n.isRead,
        createdAt: n.createdAt,
      })),
      meta: { unreadCount },
    });
  });

  router.post("/read-all", requireAuth, async (req: Request, res: Response) => {
    await col().updateMany(
      { userId: req.actor!.id, isRead: false },
      { $set: { isRead: true } },
    );
    res.json({ success: true, data: { ok: true } });
  });

  router.post("/:id/read", requireAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    if (!ObjectId.isValid(id)) throw ApiError.notFound("Notification not found");
    const result = await col().updateOne(
      { _id: new ObjectId(id), userId: req.actor!.id },
      { $set: { isRead: true } },
    );
    if (result.matchedCount === 0) throw ApiError.notFound("Notification not found");
    res.json({ success: true, data: { id, isRead: true } });
  });

  return router;
}
