import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";

/**
 * Contact form submissions from the public contact page.
 * Stored in the messages collection so the team can follow up.
 */
interface MessageDoc {
  _id: ObjectId;
  name: string;
  email: string;
  subject: string;
  message: string;
  createdAt: Date;
}

const messageBody = z.strictObject({
  name: z.string().trim().min(1, "Name is required").max(100),
  email: z.string().email("Enter a valid email address").max(254),
  subject: z.string().trim().min(1, "Subject is required").max(150),
  message: z.string().trim().min(1, "Message is required").max(2000),
});

export function createContactRouter(): Router {
  const router = Router();
  const col = () => getDb().collection<MessageDoc>("messages");

  router.post("/", async (req: Request, res: Response) => {
    const parsed = messageBody.safeParse(req.body);
    if (!parsed.success) {
      throw ApiError.validation(
        "Validation failed",
        parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
      );
    }
    const doc: MessageDoc = {
      _id: new ObjectId(),
      ...parsed.data,
      createdAt: new Date(),
    };
    await col().insertOne(doc);
    res.status(201).json({ success: true, data: { _id: String(doc._id) } });
  });

  return router;
}
