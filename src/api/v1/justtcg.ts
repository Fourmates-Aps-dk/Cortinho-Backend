import { Router, type Response, type Request } from "express";
import { z } from "zod";
import { asyncHandler } from "../../middleware/errorHandler.js";
import { validate, idParamSchema } from "../../middleware/validate.js";
import { sendSuccess, sendError } from "../../utils/response.js";
import { ErrorCode } from "../../types/api.js";
import { aiLimiter } from "../../middleware/rateLimit.js";
import { getCard as getOurCard } from "../../services/cardService.js";
import { searchCards, getCard, pickVariant, justTcgEnabled, JustTcgError } from "../../services/justTcgService.js";

const router = Router();
// JustTCG free tier allows 10 calls/min; responses are cached, so this only caps cache misses
router.use(aiLimiter);

const fail = (req: Request, res: Response, err: unknown) => {
  if (!(err instanceof JustTcgError)) throw err;
  if (err.status === 503) return sendError(res, 503, ErrorCode.INTERNAL, "JustTCG is not configured on this server", req.requestId);
  if (err.status === 429) return sendError(res, 429, ErrorCode.RATE_LIMITED, "JustTCG daily limit reached. Try again later.", req.requestId);
  return sendError(res, 502, ErrorCode.INTERNAL, `JustTCG: ${err.message}`, req.requestId);
};

// GET /v1/justtcg/status — lets the UI hide JustTCG features when no key is configured
router.get("/status", (req, res) => sendSuccess(res, { enabled: justTcgEnabled() }, 200, req.requestId));

// GET /v1/justtcg/search?q=Charizard&number=4 — candidate cards to link
router.get(
  "/search",
  validate(z.object({ q: z.string().min(2).max(100), number: z.string().max(20).optional() }), "query"),
  asyncHandler(async (req, res) => {
    const { q, number } = (req as any).parsedQuery;
    try {
      sendSuccess(res, await searchCards(q, number), 200, req.requestId);
    } catch (err) {
      fail(req, res, err);
    }
  })
);

// GET /v1/justtcg/price/:id — JustTCG price for our card's grade/condition (card must be linked)
router.get(
  "/price/:id",
  validate(idParamSchema, "params"),
  asyncHandler(async (req, res) => {
    const card = await getOurCard(req.dbUserId!, (req.params as any).id);
    if (!card) return sendError(res, 404, ErrorCode.NOT_FOUND, "Card not found", req.requestId);
    if (!card.justtcgCardId) return sendError(res, 400, ErrorCode.BAD_REQUEST, "Card is not linked to JustTCG", req.requestId);
    try {
      const jt = await getCard(card.justtcgCardId);
      sendSuccess(res, { card: { id: jt.id, name: jt.name }, price: pickVariant(jt, card) }, 200, req.requestId);
    } catch (err) {
      fail(req, res, err);
    }
  })
);

export default router;
