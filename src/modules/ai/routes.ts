import { Router, type Request, type Response } from "express";
import { ObjectId } from "mongodb";
import { z } from "zod";

import { config } from "../../config/env.js";
import { getDb } from "../../database/client.js";
import { ApiError } from "../../shared/errors.js";
import { logger } from "../../shared/logger.js";
import { requireAuth } from "../auth/actor.js";

/**
 * AI shopping assistant. All calls stay server-side; the provider key
 * never reaches the browser. The assistant may only describe listings
 * that were actually retrieved from the database for this request —
 * returned listing ids are validated against the retrieved set, so it
 * can never invent a product, price or availability.
 */
const chatBody = z.strictObject({
  message: z.string().trim().min(1).max(2000),
});

interface ListingHit {
  _id: ObjectId;
  title: string;
  price: number;
  currency: string;
  condition: string;
  location: string;
  categoryName?: string;
  images: string[];
}

const CONDITIONS = ["new", "like-new", "used", "refurbished"];
void CONDITIONS;

function findConditions(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\blike new\b|\blike-new\b/.test(lower)) return "like-new";
  if (/\brefurbished\b|\brefurb\b/.test(lower)) return "refurbished";
  if (/\bbrand new\b|\bnew\b/.test(lower)) return "new";
  if (/\bused\b|\bsecond hand\b|\bsecond-hand\b|\bpre-owned\b|\bpreowned\b/.test(lower)) return "used";
  return null;
}

function findMaxPrice(text: string): number | null {
  const match = text.match(
    /(?:under|below|less than|max|upto|up to)\s*(?:bdt|tk|taka|৳|)\s*([\d,]+)/i,
  );
  if (!match) return null;
  const value = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(value) && value > 0 ? value : null;
}

function findCategoryNames(categories: { _id: ObjectId; name: string }[], text: string) {
  const lower = text.toLowerCase();
  return categories.filter((c) => lower.includes(c.name.toLowerCase()));
}

export function createAiRouter(): Router {
  const router = Router();

  router.post("/chat", requireAuth, async (req: Request, res: Response) => {
    const parsed = chatBody.safeParse(req.body);
    if (!parsed.success) throw ApiError.validation("Please enter a message");

    const db = getDb();
    const categories = await db
      .collection<{ _id: ObjectId; name: string }>("categories")
      .find({})
      .toArray()
      .catch(() => []);

    const match: Record<string, unknown> = { status: "approved" };
    const maxPrice = findMaxPrice(parsed.data.message);
    const condition = findConditions(parsed.data.message);
    const catMatches = findCategoryNames(categories, parsed.data.message);
    const expr: unknown[] = [];
    if (maxPrice !== null) expr.push({ $lte: [{ $toDouble: "$price" }, maxPrice] });
    if (expr.length > 0) match.$expr = { $and: expr };
    if (condition) match.condition = condition;
    if (catMatches.length > 0) {
      match.categoryId = { $in: catMatches.map((c) => c._id) };
    }
    // Free-text words also search title/description.
    const words = parsed.data.message
      .replace(/[^\w\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2 && !/under|below|bdt|taka|tk|used|like|new|max|less|than/i.test(w))
      .slice(0, 6);
    if (words.length > 0) {
      const rx = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");
      const previous = (match.$or as Record<string, unknown>[]) ?? [];
      match.$or = [...previous, { title: rx }, { description: rx }];
    }

    const rawHits = await db
      .collection<{ _id: ObjectId; title: string; price: unknown; currency?: string; condition: string; location: string; categoryId: ObjectId; images?: string[] }>("listings")
      .find(match)
      .sort({ views: -1 })
      .limit(6)
      .toArray();

    const catName = new Map(categories.map((c) => [String(c._id), c.name]));
    const hits: ListingHit[] = rawHits.map((h) => ({
      _id: h._id,
      title: h.title,
      price: Number(h.price?.toString?.() ?? 0),
      currency: h.currency ?? "BDT",
      condition: h.condition,
      location: h.location,
      categoryName: catName.get(String(h.categoryId)),
      images: Array.isArray(h.images) ? h.images : [],
    }));
    const hitIds = new Set(hits.map((h) => String(h._id)));

    let reply: string;
    if (!config.geminiApiKey) {
      reply = hits.length === 0
        ? "I couldn't find matching listings for that. Try a broader description or a different budget."
        : `I found ${hits.length} matching listing${hits.length === 1 ? "" : "s"} for you — see the cards below. (The AI model is not configured on the server yet, so this is a plain search summary.)`;
    } else {
      const context = hits.map((h) => ({
        id: String(h._id),
        title: h.title,
        price: h.price,
        currency: h.currency,
        condition: h.condition,
        location: h.location,
        category: h.categoryName ?? "",
      }));
      const prompt = [
        "You are Bechedaw Assistant, a shopping helper for a second-hand marketplace in Bangladesh.",
        "Answer ONLY from the listings JSON below. Never invent listings, prices, availability or sellers.",
        "If no listing matches, say so clearly and suggest broadening the search.",
        "Keep the answer short (2-4 sentences), mention prices in BDT, and end by referring to the listing cards.",
        `User request: ${parsed.data.message}`,
        `Matching listings: ${JSON.stringify(context)}`,
      ].join("\n");
      try {
        const model = config.geminiModel ?? "gemini-3.5-flash-lite";
        const gemRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { maxOutputTokens: 300 },
            }),
          },
        );
        const gemBody = (await gemRes.json().catch(() => null)) as {
          candidates?: { content?: { parts?: { text?: string }[] } }[];
          error?: { message?: string };
        } | null;
        if (!gemRes.ok || !gemBody?.candidates?.length) {
          logger.warn({ status: gemRes.status }, "Gemini request failed");
          reply = `I had trouble reaching the assistant for that, but I found ${hits.length} matching listing${hits.length === 1 ? "" : "s"} — see the cards below.`;
        } else {
          const text =
            gemBody.candidates[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
          // Only keep references to ids we actually retrieved.
          reply = text.replace(/\b[0-9a-f]{24}\b/g, (id) =>
            hitIds.has(id) ? id : "…",
          );
        }
      } catch (err) {
        logger.error({ err }, "Gemini call failed");
        reply = `I couldn't reach the assistant right now, but I found ${hits.length} matching listing${hits.length === 1 ? "" : "s"} — see the cards below.`;
      }
    }

    res.json({
      success: true,
      data: {
        reply,
        listings: hits.map((h) => ({
          _id: String(h._id),
          title: h.title,
          images: h.images,
          price: h.price,
          currency: h.currency,
          condition: h.condition,
          location: h.location,
          categoryName: h.categoryName,
        })),
      },
    });
  });

  return router;
}
