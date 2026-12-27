import { ObjectId } from "mongodb";

import { getDb } from "../database/client.js";
import { logger } from "./logger.js";

export type NotificationType =
  | "seller_application"
  | "listing_moderation"
  | "order"
  | "payment";

/**
 * Best-effort in-app notification. A failed notification must never
 * fail the action that triggered it, so errors are only logged.
 */
export async function notifyUser(
  userId: string | null | undefined,
  type: NotificationType,
  title: string,
  message: string,
  link?: string | null,
): Promise<void> {
  if (!userId) return;
  try {
    await getDb().collection("notifications").insertOne({
      _id: new ObjectId(),
      userId,
      type,
      title,
      message,
      link: link ?? null,
      isRead: false,
      createdAt: new Date(),
    });
  } catch (err) {
    logger.warn({ err }, "Failed to create notification");
  }
}
