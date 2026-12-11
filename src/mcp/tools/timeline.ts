import { z } from "zod";
import { addCardNote, addCardNoteSchema, listCardEvents, type CardEvent } from "../../services/cardEventService.js";
import { ValidationError } from "../../middleware/errorHandler.js";
import { defineTool, mcpActor, ok, toolError } from "../registry.js";
import { notFound } from "./cards.js";

const eventDto = (e: CardEvent) => ({
  id: e.id, type: e.type, source: e.source, clientName: e.clientName,
  changes: e.changes, note: e.note, occurredAt: e.occurredAt, createdAt: e.createdAt,
});
const cardId = z.number().int().positive();

export const timelineTools = [
  defineTool({
    name: "get_card_timeline",
    description: "Get one card's history, newest first: creation, edits, price logs, status and visibility changes, notes, and who made each (web, an app, import). Paginated (pageSize max 100). Returns { cardId, items, total, page, pageSize }. Any money inside changes is in USD.",
    input: z.object({
      cardId,
      page: z.number().int().positive().default(1),
      pageSize: z.number().int().min(1).max(100).default(20),
    }),
    policy: { permissions: ["read"], destructive: false },
    run: async (ctx, { cardId, page, pageSize }) => {
      const r = await listCardEvents(ctx.dbUserId, cardId, { page, pageSize });
      if (!r) return notFound("Card", cardId);
      return ok({ cardId, items: r.items.map(eventDto), total: r.total, page, pageSize }, `${r.items.length} of ${r.total} events for card ${cardId}.`);
    },
  }),
  defineTool({
    name: "add_card_log",
    description: "Add a free-text note (1 to 2000 characters) to one card's history, optionally dated with occurredAt (ISO date-time, not in the future). The note shows in the card's history.",
    input: addCardNoteSchema.extend({ cardId }),
    policy: { permissions: ["write"], destructive: false },
    run: async (ctx, { cardId, ...note }) => {
      try {
        const event = await addCardNote(ctx.dbUserId, cardId, note, mcpActor(ctx));
        if (!event) return notFound("Card", cardId);
        return ok({ event: eventDto(event), targetIds: { cardId } }, `Added a note to card ${cardId}.`);
      } catch (err) {
        if (err instanceof ValidationError) return toolError(err.message, "invalid_args");
        throw err;
      }
    },
  }),
];
