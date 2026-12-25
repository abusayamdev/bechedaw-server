import { Router, type Request, type Response } from "express";
import multer, { MulterError } from "multer";

import { config } from "../../config/env.js";
import { ApiError } from "../../shared/errors.js";
import { logger } from "../../shared/logger.js";
import { requireAuth } from "../auth/actor.js";

/**
 * Image uploads via ImgBB. Set IMGBB_API_KEY in .env to enable.
 * POST /api/v1/uploads/images — authenticated, multipart field "image".
 * Files are validated (type/size) server-side, forwarded to ImgBB as
 * base64, and only the returned URLs are stored by clients. The API key
 * stays server-side; ImgBB's delete_url is never returned to clients.
 * Returns 503 until IMGBB_API_KEY is configured in server/.env.
 */
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new ApiError(400, "VALIDATION_ERROR", "Only JPG, PNG, WebP or GIF images are allowed"));
    }
  },
});

interface ImgbbResponse {
  success?: boolean;
  data?: { url?: string; display_url?: string; thumb?: { url?: string } };
  error?: { message?: string };
}

export function createUploadsRouter(): Router {
  const router = Router();
  router.use(requireAuth);

  router.post("/images", (req: Request, res: Response) => {
    upload.single("image")(req, res, async (err: unknown) => {
      try {
        if (err instanceof MulterError) {
          throw ApiError.validation(
            err.code === "LIMIT_FILE_SIZE"
              ? "Image must be smaller than 5 MB"
              : "Could not receive that file",
          );
        }
        if (err) throw err;
        if (!config.imgbbApiKey) {
          throw new ApiError(
            503,
            "NOT_READY",
            "Image upload is not configured yet (IMGBB_API_KEY missing on server)",
          );
        }
        const file = req.file;
        if (!file) throw ApiError.validation("Please choose an image file");

        const form = new URLSearchParams({
          image: file.buffer.toString("base64"),
        });
        const imgbbRes = await fetch(
          `https://api.imgbb.com/1/upload?key=${encodeURIComponent(config.imgbbApiKey)}`,
          { method: "POST", body: form },
        );
        const body = (await imgbbRes.json().catch(() => null)) as ImgbbResponse | null;
        const url = body?.data?.url;
        if (!imgbbRes.ok || !body?.success || !url) {
          logger.warn({ status: imgbbRes.status }, "ImgBB upload failed");
          throw new ApiError(
            502,
            "INTERNAL_ERROR",
            "Image upload failed. Please try a different image.",
          );
        }

        res.status(201).json({
          success: true,
          data: {
            url,
            displayUrl: body.data?.display_url ?? url,
            thumbUrl: body.data?.thumb?.url ?? null,
          },
        });
      } catch (e) {
        if (e instanceof ApiError) {
          res.status(e.status).json({
            success: false,
            error: { code: e.code, message: e.message },
          });
          return;
        }
        logger.error({ err: e }, "Image upload error");
        res.status(500).json({
          success: false,
          error: { code: "INTERNAL_ERROR", message: "Image upload failed" },
        });
      }
    });
  });

  return router;
}
