import { Router } from "express";
import { asyncHandler } from "../../middleware/errorHandler.js";
import { validate } from "../../middleware/validate.js";
import { sendSuccess, sendError } from "../../utils/response.js";
import { ErrorCode } from "../../types/api.js";
import { getProfile, updateProfile, updateProfileSchema } from "../../services/profileService.js";
import { db } from "../../../db.js";
import { users } from "../../../drizzle/schema.js";
import { eq, and, ne, sql } from "drizzle-orm";

const router = Router();

// GET /v1/profile
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const user = await getProfile(req.dbUserId!);
    if (!user) return sendError(res, 404, ErrorCode.NOT_FOUND, "User not found", req.requestId);
    sendSuccess(res, user, 200, req.requestId);
  })
);

// GET /v1/profile/username/check?u=nouman
router.get(
  "/username/check",
  asyncHandler(async (req, res) => {
    const u = (req.query.u as string || "").toLowerCase().trim();
    if (!u || !/^[a-z0-9_-]{3,40}$/.test(u)) {
      return sendError(res, 400, ErrorCode.VALIDATION_ERROR, "Username must be 3–40 chars: letters, numbers, _ or -", req.requestId);
    }
    const existing = await db.query.users.findFirst({
      where: and(sql`LOWER(${users.username}) = ${u}`, ne(users.id, req.dbUserId!)),
      columns: { id: true },
    });
    sendSuccess(res, { available: !existing, username: u }, 200, req.requestId);
  })
);

// PATCH /v1/profile
router.patch(
  "/",
  validate(updateProfileSchema),
  asyncHandler(async (req, res) => {
    const result = await updateProfile(req.dbUserId!, req.body);
    if ("error" in result) {
      return sendError(res, 409, ErrorCode.VALIDATION_ERROR, "Username already taken", req.requestId);
    }
    sendSuccess(res, result, 200, req.requestId);
  })
);

export default router;
