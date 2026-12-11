// Connected apps (spec §7.8): the user's MCP connection grants. All routes are scoped to req.dbUserId;
// another user's or a missing id is 404 either way.
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errorHandler.js";
import { validate, idParamSchema } from "../../middleware/validate.js";
import { sendError, sendSuccess } from "../../utils/response.js";
import { ErrorCode } from "../../types/api.js";
import { env } from "../../config/env.js";
import { PERMISSIONS, type Permission } from "../../mcp/types.js";
import { listGrants, restoreGrant, revokeGrant, updateGrantPermissions, type Grant } from "../../mcp/grants.js";

const router = Router();

const grantDto = (g: Grant) => ({
  id: g.id,
  clientName: g.clientName,
  clientVerifiedDomain: g.clientVerifiedDomain,
  clientRedirectDomain: g.clientRedirectDomain,
  // Only a CIMD client id (an https URL) is meaningful to show; a DCR id is an opaque credential-like string.
  clientId: g.clientId.startsWith("https://") ? g.clientId : null,
  permissions: g.permissions,
  status: g.status,
  createdAt: g.createdAt,
  lastUsedAt: g.lastUsedAt,
  revokedAt: g.revokedAt,
});

const notFound = (req: Request, res: Response) =>
  sendError(res, 404, ErrorCode.NOT_FOUND, "Connection not found", req.requestId);

const patchSchema = z.object({ permissions: z.array(z.enum(PERMISSIONS as [Permission, ...Permission[]])).max(4) });

router.get("/info", (req, res) => {
  const allowed = env.MCP_ALLOWED_USERS?.split(",").map((s) => s.trim()).filter(Boolean);
  const enabled = env.MCP_ENABLED && (!allowed || allowed.includes(String(req.dbUserId)));
  sendSuccess(res, { enabled, url: enabled ? env.MCP_RESOURCE_URL ?? null : null }, 200, req.requestId);
});

router.get("/grants", asyncHandler(async (req, res) => {
  sendSuccess(res, (await listGrants(req.dbUserId!)).map(grantDto), 200, req.requestId);
}));

router.patch("/grants/:id", validate(idParamSchema, "params"), validate(patchSchema), asyncHandler(async (req, res) => {
  const g = await updateGrantPermissions(req.dbUserId!, (req.params as any).id, req.body.permissions);
  if (!g) return notFound(req, res);
  sendSuccess(res, grantDto(g), 200, req.requestId);
}));

router.delete("/grants/:id", validate(idParamSchema, "params"), asyncHandler(async (req, res) => {
  if (!(await revokeGrant(req.dbUserId!, (req.params as any).id))) return notFound(req, res);
  sendSuccess(res, { revoked: true }, 200, req.requestId);
}));

router.post("/grants/:id/restore", validate(idParamSchema, "params"), asyncHandler(async (req, res) => {
  const g = await restoreGrant(req.dbUserId!, (req.params as any).id);
  if (!g) return notFound(req, res);
  sendSuccess(res, grantDto(g), 200, req.requestId);
}));

export default router;
