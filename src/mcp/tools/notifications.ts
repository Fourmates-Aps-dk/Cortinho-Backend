import { z } from "zod";
import { listNotifications, markRead, markReadSchema } from "../../services/notificationService.js";
import { defineTool, ok, toOutput } from "../registry.js";

export const notificationTools = [
  defineTool({
    name: "list_notifications",
    description:
      "List the user's most recent in-app notifications (e.g. wishlist price alerts), newest first, with the total unread count. Returns { items, unread }.",
    input: z.object({ limit: z.number().int().min(1).max(50).default(20) }),
    policy: { permissions: ["read"], destructive: false },
    run: async (ctx, { limit }) => {
      const r = await listNotifications(ctx.dbUserId, limit);
      return ok({ items: r.items.map((n) => toOutput(n)), unread: r.unread }, `${r.items.length} notifications, ${r.unread} unread.`);
    },
  }),
  defineTool({
    name: "mark_notifications_read",
    description: "Mark the user's in-app notifications as read: the given ids (up to 200), or all unread ones when ids is omitted.",
    input: markReadSchema.extend({ ids: z.array(z.number().int().positive()).min(1).max(200).optional() }), // [] is invalid, not "all"
    policy: { permissions: ["write"], destructive: false, idempotent: true },
    run: async (ctx, { ids }) => {
      await markRead(ctx.dbUserId, ids);
      return ok({ ok: true }, ids?.length ? `Marked ${ids.length} notification ids as read.` : "Marked all notifications as read.");
    },
  }),
];
